// gojo artifacts publish: one commit with this workspace's folder, on top of what
// the team has, pushed without force.
//
// Several workspaces (and their agents) write in this clone at any time, so
// nothing here needs a clean clone and no file changes before the push went
// through. The commit is built from Git objects in a temporary index:
//   ours    the folder as it is on disk now (one snapshot)
//   base    the version our files come from
//   theirs  the folder in origin/<ref>
// The three are merged file by file, which is what a rebase of that one commit
// would do; every other path is taken from origin as it is. On a conflict there
// is nothing to abort. After the push the clone moves to the new commit, with
// Git's own check that no file with local changes is overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { sleep } from './cli/output.mjs';
import { maskGitUrl, maskTextUrls } from './core/git.mjs';
import { realpathLoose } from './core/paths.mjs';
import {
  accentTwins, assertDeclaredBranch, branchRewritten, claimProblem, claimsWith, CLAIMS_FILE, clashes, clashText, cloneGit, fetchClone, folderClaim, listed as list, LOCAL_EXCLUDES, movedToTip, originRef, plain, publishedCommit, readClaims, recordPublished, shellWord, sparseFolders,
  treeHere, withCloneLock, withTemporaryIndex, workspaceKeys,
} from './org-artifacts-clone.mjs';
import { contentsOf, finishInterrupted, moveTree, replaceFiles, waitForGit } from './org-artifacts-move.mjs';
import { inTheWay, keepFolders, linkState, requireArtifacts, waitingText } from './org-artifacts.mjs';
import { credentialFileReason, secretFindings } from './superproject.mjs';

const RETRIES = 3;
const PUSH_TIMEOUT_MS = 10 * 60 * 1000;
const FILE = /^100/;
const same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const files = (n) => `${n} file${n === 1 ? '' : 's'}`;

// ── reading a folder as a map: path -> { mode, oid } ────────────────────────

const entriesOf = (out, pattern) => new Map(out.split('\0').filter(Boolean).map((line) => pattern.exec(line))
  .filter(Boolean).map((m) => [m.groups.path, { mode: m.groups.mode, oid: m.groups.oid }]));

function treeFolder(git, rev, folder) {
  if (!rev) return new Map();
  const found = entriesOf(git.must(['ls-tree', '-r', '-z', '--full-tree', rev, '--', folder], 'could not read the artifacts'), /^(?<mode>\d+) \w+ (?<oid>[0-9a-f]+)\t(?<path>[^]+)$/);
  if (found.has(folder)) throw new UserError(`${folder} in the artifacts repository is not a folder; choose another name with artifacts.folder in domain.json`);
  return found;
}

const indexFolder = (git, folder, index = null) => entriesOf(
  git.must(['ls-files', '-s', '-z', '--', folder], 'could not read the artifacts index', { index }), /^(?<mode>\d+) (?<oid>[0-9a-f]+) 0\t(?<path>[^]+)$/);

/** Make the folder's entries of an index exactly `wanted`. Files on disk are not touched. */
function setIndexFolder(git, folder, wanted, index = null) {
  const now = indexFolder(git, folder, index);
  const none = '0'.repeat(40);
  // Removals first: a file may have become a folder.
  const lines = [
    ...[...now.keys()].filter((p) => !wanted.has(p)).map((p) => `0 ${none}\t${p}`),
    ...[...wanted].filter(([p, entry]) => !same(entry, now.get(p))).map(([p, entry]) => `${entry.mode} ${entry.oid}\t${p}`),
  ];
  if (lines.length) git.must(['update-index', '-z', '--index-info'], 'could not update the artifacts index', { input: `${lines.join('\0')}\0`, index });
}

/** The tree of `rev` (null: empty) with the folder, and optionally the claim index, replaced. */
function treeWith(git, rev, folder, entries, claims = null) {
  return withTemporaryIndex(git, (index) => {
    git.must(['read-tree', ...(rev ? [rev] : ['--empty'])], 'could not read the artifacts', { index });
    setIndexFolder(git, folder, entries, index);
    if (claims) git.must(['update-index', '--add', '--cacheinfo', `100644,${claims},${CLAIMS_FILE}`], 'could not add the claim', { index });
    // Contents that were never downloaded are fine: they are in the team's commit already.
    return git.must(['write-tree', '--missing-ok'], 'could not write the artifacts tree', { index }).trim();
  });
}

const storeBlob = (git, content) => git.must(['hash-object', '-w', '--stdin'], 'could not store a file', { input: content }).trim();

// ── our side: a snapshot of the folder ──────────────────────────────────────

const tooLarge = (names, maxFileMiB) => new UserError(`nothing was published: ${names.length === 1 ? 'a file is' : `${names.length} files are`} larger than ${maxFileMiB} MiB (artifacts.maxFileMiB in domain.json):${list(names)}`);

/**
 * Refuse what gojo cannot check. A Git filter (Git LFS is one) stores something
 * else than the file, so a secret or a huge file would pass unseen. Asked of the
 * files on disk, and before Git reads them: that is when a filter runs.
 */
function assertPlainFiles(git, names, maxFileMiB) {
  if (!names.length) return;
  const large = names.filter((rel) => { try { return fs.lstatSync(path.join(git.dir, rel)).size > maxFileMiB * 1024 * 1024; } catch { return false; } });
  if (large.length) throw tooLarge(large, maxFileMiB);
  const values = git.must(['check-attr', '-z', '--stdin', 'filter'], 'could not read the attributes of the files', { input: names.map((name) => `${name}\0`).join('') }).split('\0');
  const filtered = [];
  for (let i = 0; i + 2 < values.length; i += 3) if (!['unspecified', 'unset'].includes(values[i + 2])) filtered.push(`${values[i]} (filter=${values[i + 2]})`);
  if (filtered.length) throw new UserError(`nothing was published: Git stores something else than these files, because .gitattributes gives them a filter, so gojo cannot check what would be shared. Git LFS is not supported for artifacts. Take the filter out of .gitattributes, or move the files out:${list(filtered)}`);
}

function snapshot(git, shared) {
  const { folder, maxFileMiB } = shared;
  const listed = git.must(['ls-files', '-z', '--others', '--modified', '--exclude-standard', '--', folder], 'could not list the files to publish').split('\0').filter(Boolean);
  assertPlainFiles(git, [...new Set(listed)].filter((rel) => fs.lstatSync(path.join(git.dir, rel), { throwIfNoEntry: false })), maxFileMiB);
  return withTemporaryIndex(git, (index) => {
    // A copy of the real index: what is staged there for other folders stays there and is never read here.
    // It keeps its time: Git reads a file again when the index is not newer. A newer copy would hide an edit of
    // the same length made in the second the file arrived. Whole seconds, because most Gits compare only those.
    try {
      const real = path.join(git.dir, '.git', 'index');
      const time = Math.floor(fs.statSync(real).mtimeMs / 1000);
      fs.copyFileSync(real, index);
      fs.utimesSync(index, time, time);
    } catch { /* nothing was ever checked out */ }
    let r;
    for (let attempt = 0; attempt < 3; attempt++) { // a file may come or go while Git reads the folder
      r = git.run(['-c', 'core.safecrlf=false', '-c', 'advice.addEmbeddedRepo=false', 'add', '-A', '--', folder], { index });
      if (r.status === 0) {
        const files = indexFolder(git, folder, index);
        const tracked = indexFolder(git, folder);
        assertPlainFiles(git, [...files.keys()].filter((p) => !same(files.get(p), tracked.get(p))), maxFileMiB); // what came since the list was made
        // Git reads café from the disk in one spelling; a file that the team spells the other way is that file, not a second one.
        for (const [name, twin] of accentTwins(git, [...files.keys()].filter((p) => !tracked.has(p)))) { files.set(twin, files.get(name)); files.delete(name); }
        return files;
      }
    }
    const reason = maskTextUrls((r.stderr || '').trim().split('\n').pop() || 'git add failed');
    if (/does not have a commit checked out/.test(r.stderr)) throw new UserError(`nothing was published: there is a Git repository inside ${folder}/ (${plain(reason)}); move it out, or delete its .git folder`);
    throw new UserError(`nothing was published: could not read ${folder}/ (${plain(reason)})`);
  });
}

/**
 * Files that were renamed here in letter case only: index name -> name on disk.
 * Where the disk ignores case, Git does not see such a rename. Only the file's own
 * name counts: a folder may have kept an old spelling for other reasons.
 */
function caseRenames(git, files) {
  const renames = new Map();
  if (git.text(['config', '--bool', 'core.ignorecase']) !== 'true') return renames;
  const listings = new Map();
  const listing = (dir) => {
    if (!listings.has(dir)) { let names = []; try { names = fs.readdirSync(path.join(git.dir, dir)).map((name) => name.normalize('NFC')); } catch { /* gone */ } listings.set(dir, { all: new Set(names), lower: new Map(names.map((name) => [name.toLowerCase(), name])) }); }
    return listings.get(dir);
  };
  for (const file of files) {
    const [dir, name] = [path.posix.dirname(file), path.posix.basename(file).normalize('NFC')];
    const { all, lower } = listing(dir);
    const now = all.has(name) ? null : lower.get(name.toLowerCase());
    if (now) renames.set(file, `${dir}/${now}`);
  }
  return renames;
}

/** Files of the folder that Git ignores, so nobody else gets them. What gojo itself keeps out (.DS_Store) is not worth a word. */
const ignoredFiles = (git, folder) => (git.text(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', folder]) || '').split('\0')
  .filter((file) => file && !LOCAL_EXCLUDES.includes(path.posix.basename(file)));

/** Everything this publish would add to the repository: names, kinds, sizes and secrets, checked in the objects that are sent. */
function assertPublishable(git, added, maxFileMiB, checked) {
  const fresh = added.filter(([p, { oid }]) => !checked.has(`${oid} ${p}`));
  const of = (test) => fresh.filter(([, { mode }]) => test(mode)).map(([p]) => p);
  const links = of((mode) => mode === '120000');
  if (links.length) throw new UserError(`nothing was published: symbolic links are not shared; replace each with the file it leads to:${list(links)}`);
  const settings = fresh.map(([p]) => p).filter((p) => p.split('/').some((name) => name.toLowerCase() === '.claude'));
  if (settings.length) throw new UserError(`nothing was published: a .claude folder holds settings, hooks and skills that Claude Code would use on the computer of everyone who gets it, so it is not shared with the artifacts. Move it out:${list(settings)}`);
  const repositories = of((mode) => !FILE.test(mode) && mode !== '120000');
  if (repositories.length) throw new UserError(`nothing was published: a Git repository cannot be inside the artifacts; move it out, or delete its .git folder:${list(repositories)}`);
  if (!fresh.length) return;
  const sizes = git.must(['cat-file', '--batch-check=%(objectsize)'], 'could not check the files', { input: `${fresh.map(([, { oid }]) => oid).join('\n')}\n` }).trim().split('\n').map(Number);
  const large = fresh.filter((_, i) => sizes[i] > maxFileMiB * 1024 * 1024).map(([p]) => p);
  if (large.length) throw tooLarge(large, maxFileMiB);
  const findings = [];
  for (const [{ path: p }, content] of contentsOf(git, fresh.map(([p, { oid }]) => ({ path: p, oid })), { raw: true })) {
    const name = credentialFileReason(p);
    findings.push(...(name ? [`${p}: ${name}`] : secretFindings(p, content)));
  }
  if (findings.length) throw new UserError(`nothing was published: the secret scan found ${findings.length === 1 ? 'a problem' : `${findings.length} problems`}. Remove the secret (and replace it where it is used, if it is real):${list(findings)}`);
  for (const [p, { oid }] of fresh) checked.add(`${oid} ${p}`);
}

const CONTROL = /[\x00-\x1f\x7f-\x9f\ufffd]/; // eslint-disable-line no-control-regex

/**
 * Refuse new names that other computers cannot take: two that are one file on
 * macOS and Windows, or characters no program shows. Only what this publish
 * adds: a pair that is there already must not stop everybody.
 */
function assertNames(merged, theirs) {
  const added = [...merged.keys()].filter((p) => !theirs.has(p));
  const odd = added.filter((p) => CONTROL.test(p));
  if (odd.length) throw new UserError(`nothing was published: a file name cannot hold a line break or another control character (shown as ? here). Rename:${list(odd)}`);
  const parents = (p) => { const all = []; for (let up = p; up !== '.'; up = path.posix.dirname(up)) all.push(up); return all; };
  const spelled = new Map(); // folders count too: Reports/a.html and reports/b.html
  for (const p of merged.keys()) for (const name of parents(p)) { const key = name.normalize('NFC').toLowerCase(); spelled.set(key, (spelled.get(key) || new Set()).add(name)); }
  const there = new Set([...theirs.keys()].flatMap(parents));
  const pairs = [...spelled.values()].filter((names) => names.size > 1 && [...names].some((name) => !there.has(name))).map((names) => [...names].sort().join(' and '));
  if (pairs.length) throw new UserError(`nothing was published: names that differ only in upper and lower case, or in how an accent is written, are one file on macOS and Windows. Rename yours, or use the name that is there:${list(pairs)}`);
}

// ── base: the version our files come from ───────────────────────────────────

/** Every version of each file in the folder that the team published since `base`, on a line that was rewritten since too. */
function publishedVersions(git, base, published, folder) {
  const versions = new Map();
  if (!published) return versions;
  const tokens = git.must(['log', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=', '-z', base ? `${base}..${published}` : published, '--', folder], 'could not read the history of the artifacts').split('\0');
  for (let i = 0; i < tokens.length - 1; i++) {
    const m = /^\s*:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) \w+$/.exec(tokens[i]);
    if (!m) continue;
    const file = tokens[++i];
    versions.set(file, (versions.get(file) || new Set()).add(m[1]));
  }
  return versions;
}

/**
 * Normally the folder at the merge base. The clone cannot always move to the
 * newest commit (another workspace has changes in the way), so its HEAD may be
 * older than our files. The index knows better: an entry there that the team
 * published is the version the file on disk was made from, and a file that is
 * not there while the team deleted it is one we do not have any more.
 */
function baseFolder(git, base, published, folder, staged) {
  const entries = treeFolder(git, base && treeHere(git, base), folder);
  const versions = publishedVersions(git, base, published, folder);
  for (const [p, entry] of staged) if (versions.get(p)?.has(entry.oid)) entries.set(p, entry);
  // A file that is not in the index was taken out here by gojo when the team deleted it. Without
  // this, one that a teammate brought back since would look like deleted by this workspace.
  for (const p of [...entries.keys()]) if (!staged.has(p) && [...(versions.get(p) || [])].some((oid) => /^0+$/.test(oid))) entries.delete(p);
  return entries;
}

// ── merging ─────────────────────────────────────────────────────────────────

/** The merged content of a text file changed on both sides, or null when the changes touch the same lines (or it is no text). */
function mergeText(git, ours, base, theirs) {
  const dir = fs.mkdtempSync(path.join(git.dir, '.git', 'gojo-merge-'));
  try {
    const names = Object.entries({ ours, base, theirs }).map(([name, { oid }]) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, git.must(['cat-file', 'blob', oid], 'could not read a file to merge', { encoding: 'buffer' }));
      return file;
    });
    const r = git.run(['merge-file', '-p', '-q', ...names], { encoding: 'buffer' });
    return r.status === 0 ? storeBlob(git, r.stdout) : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function mergeFolder(git, base, ours, theirs) {
  const merged = new Map(theirs);
  const conflicts = [];
  for (const p of new Set([...base.keys(), ...ours.keys()])) {
    const [b, o, t] = [base.get(p), ours.get(p), theirs.get(p)];
    if (same(o, t) || same(o, b)) continue;
    if (same(t, b)) { if (o) merged.set(p, o); else merged.delete(p); continue; }
    const text = b && o && t && [b, o, t].every(({ mode }) => FILE.test(mode))
      ? (o.oid === t.oid || t.oid === b.oid ? o.oid : o.oid === b.oid ? t.oid : mergeText(git, o, b, t)) : null;
    if (text) merged.set(p, { mode: o.mode === b.mode ? t.mode : o.mode, oid: text });
    else conflicts.push(p);
  }
  // A file on one side and a folder of the same name on the other.
  for (const p of merged.keys()) {
    for (let up = path.posix.dirname(p); up !== '.'; up = path.posix.dirname(up)) if (merged.has(up)) conflicts.push(up);
  }
  return { merged, conflicts: [...new Set(conflicts)].sort() };
}

function conflictError(shared, conflicts, theirs) {
  const gone = conflicts.filter((p) => !theirs.has(p));
  const changed = conflicts.filter((p) => theirs.has(p));
  const lines = ['nothing was published, and your files are as you left them.'];
  if (changed.length) {
    lines.push(`You and a teammate changed the same part of ${files(changed.length)}:${list(changed)}`,
      "For each one: take the team's version, put your change into it, then publish again. This takes the team's version and keeps a copy of yours:",
      `  gojo artifacts take ${shellWord(changed[0])}`);
  }
  if (gone.length) lines.push(`A teammate deleted or moved ${files(gone.length)} that you changed:${list(gone)}`, 'For each one: delete yours too, or save it under another name, then publish again.');
  return new UserError(lines.join('\n'));
}

// ── after the push: moving the clone ────────────────────────────────────────

/**
 * Bring the clone to `target`: first this folder (teammates' changes to it),
 * then everything else. When a local change is in the way of either step, the
 * step is not made as a whole and the clone stays where it is, and the
 * index still tells the next publish which versions our files come from.
 */
function advance(git, shared, { head, base, published, ours, merged, target }) {
  if (!target) return true;
  const { folder } = shared;
  const mine = treeHere(git, treeWith(git, base, folder, ours));
  const both = treeHere(git, treeWith(git, base, folder, merged));
  const moved = moveTree(git, mine, both) && moveTree(git, both, treeHere(git, target), () => {
    // Commits someone made here by hand are now one published commit (this folder) and
    // uncommitted changes (other folders). Keep them reachable.
    if (head && !git.isAncestor(head, target) && !git.isAncestor(head, published)) git.run(['update-ref', `refs/gojo/replaced/${head.slice(0, 12)}`, head]);
    return git.run(['update-ref', '-m', 'gojo artifacts publish', 'HEAD', target, head || '0'.repeat(40)]).status === 0;
  });
  if (moved) movedToTip(git, shared, target);
  return moved;
}

// ── publish ─────────────────────────────────────────────────────────────────

/** With the lock held: the clone is complete, on its branch and has the folder, or a UserError that starts with `failed`. */
function assertReady(git, { clone, folder, ref }, failed) {
  // A file that arrived only in part looks like an edit; it must not get into the snapshot.
  try { finishInterrupted(git); } catch (error) { throw new UserError(`${failed}: ${error.message}`); }
  keepFolders(clone);
  if (git.text(['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${ref}`) throw new UserError(`${failed}: the clone at ${clone} is not on ${ref}; run gojo sync`);
  if (!sparseFolders(git).includes(folder)) throw new UserError(`${failed}: ${folder}/ is not checked out in ${clone}; run gojo sync`);
  if (git.text(['ls-files', '-u'])) throw new UserError(`${failed}: the clone at ${clone} has an unfinished merge; finish or abort it there`);
}

function commitMessage(git, shared, wanted, { base, head, changed }) {
  let text = String(wanted || '').trim();
  if (!text && head && head !== base) { // a commit someone made in the clone by hand
    text = (git.text(['log', '-1', '--format=%s', base ? `${base}..${head}` : head, '--', shared.folder]) || '').replace(/^artifacts\([^)]*\): /, '');
  }
  if (!text) text = changed ? `update ${files(changed)}` : 'claim the folder';
  const findings = secretFindings('message', Buffer.from(text));
  if (findings.length) throw new UserError(`nothing was published: the message contains a secret:${list(findings)}`);
  return `artifacts(${shared.folder}): ${text}`;
}

/** What the server said when it refused a push: its own lines first (a branch policy explains itself there). */
function refusal(stderr) {
  const lines = maskTextUrls(stderr || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const said = [...lines.filter((line) => line.startsWith('remote:')).map((line) => line.slice(7).trim()), ...lines.filter((line) => /^(!|fatal:|error:)/.test(line))].filter(Boolean);
  return (said.length ? said : lines).slice(0, 4).map(plain).join('; ') || 'no reason given';
}

/** Push one commit. Returns { sent, raced, reason, unknown }; the origin ref is fresh afterwards, or `unknown` says that it could not be read. */
function send(git, shared, commit, tip) {
  const push = git.run(['-c', 'push.recurseSubmodules=no', 'push', '-q', '--no-follow-tags', 'origin', `${commit}:refs/heads/${shared.ref}`], { timeout: PUSH_TIMEOUT_MS });
  if (push.status === 0) return { sent: true };
  const reason = refusal(push.error?.message || push.stderr);
  try { fetchClone(git, shared); } catch (error) { return { sent: false, unknown: true, reason: `${reason}; ${error.message}` }; }
  const now = git.commit(originRef(shared));
  if (now && git.isAncestor(commit, now)) return { sent: true }; // it arrived, only the answer did not
  return { sent: false, reason, raced: now !== tip || /cannot lock ref|failed to update ref|fetch first|non-fast-forward/i.test(push.stderr || '') };
}

/**
 * Publish this workspace's folder. Returns { commit, added, changed, deleted,
 * renamed (in letter case only), ignored, claimed, incomplete, rewritten, folder, ref }: commit null when there was nothing to
 * publish, incomplete says why the clone could not move to the newest commit,
 * rewritten when somebody force-pushed the branch since the last time, left a
 * text about files that cannot be here. Throws UserError; then nothing was published and every local file is as it was.
 */
export function publishArtifacts(ws, domain, { message = '' } = {}) {
  const shared = requireArtifacts(ws, domain);
  const { folder, clone } = shared;
  const link = linkState(ws, shared, domain);
  if (link.state !== 'link') throw new UserError(`nothing was published: ${link.text}`);
  const keys = workspaceKeys(ws);
  if (!keys.length) throw new UserError(`nothing was published: this workspace has no origin, and ${folder}/ is claimed with the address of the workspace repository. Add it first: git remote add origin <url>`);
  return withCloneLock(clone, () => {
    const git = cloneGit(clone, { prompt: true });
    assertReady(git, shared, 'nothing was published');
    if (git.text(['var', 'GIT_COMMITTER_IDENT']) === null || git.text(['var', 'GIT_AUTHOR_IDENT']) === null) throw new UserError('nothing was published: Git does not know who you are; set user.name and user.email (git config --global)');
    fetchClone(git, shared);
    assertDeclaredBranch(git, shared);
    const staged = indexFolder(git, folder);
    const all = snapshot(git, shared);
    const renames = caseRenames(git, all.keys());
    const ignored = ignoredFiles(git, folder);
    const checked = new Set();
    let last = '';
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const tip = git.commit(originRef(shared));
      const head = git.commit('HEAD');
      // Not the tip: after a force push that line does not say which files here came from the team.
      const published = publishedCommit(git, shared);
      const rewritten = branchRewritten(git, shared);
      const base = (published && head && git.text(['merge-base', head, published])) || null;
      // Read again on every attempt: another workspace may have claimed the folder just now.
      const claim = folderClaim(git, originRef(shared), folder, keys);
      if (['other', 'invalid'].includes(claim.state)) throw new UserError(`nothing was published: ${claim.text}`);
      const from = baseFolder(git, base, published, folder, staged);
      const theirs = treeFolder(git, tip, folder);
      // Files that are left out here stay as the team has them. One that was changed here before that is not
      // in the index either, so it stays on disk; it is in the way when the pair is gone, and a conflict then.
      const { files: left } = clashes(git, tip);
      const ours = new Map([...all].filter(([p]) => !left.has(p)));
      const here = new Map([...all].filter(([p, entry]) => !left.has(p) || same(entry, staged.get(p))));
      for (const p of left) from.delete(p);
      if (!ours.size && from.size) {
        throw new UserError(`nothing was published: ${folder}/ is empty here, and publishing that would delete ${files(from.size)} for everyone. To get them back: gojo artifacts take ${folder}`);
      }
      const { merged, conflicts } = mergeFolder(git, from, ours, theirs);
      if (conflicts.length) throw conflictError(shared, conflicts, theirs);
      // The merge went by the old names, so a teammate's change to such a file is in. A name that the team took meanwhile stays theirs.
      const renamed = [...renames].filter(([from, to]) => merged.has(from) && !merged.has(to) && !left.has(from));
      for (const [from, to] of renamed) { merged.set(to, merged.get(from)); merged.delete(from); }
      assertNames(merged, theirs);
      const changed = [...new Set([...merged.keys(), ...theirs.keys()])].filter((p) => !same(merged.get(p), theirs.get(p)));
      const claimed = claim.state === 'free' && merged.size > 0;
      if (claimed && claimProblem(keys)) throw new UserError(`nothing was published: ${claimProblem(keys)}`);
      const finish = (target, commit) => {
        // What is published is published: trouble here only means that the clone moves later.
        let incomplete = null;
        try {
          recordPublished(git, shared);
          if (!advance(git, shared, { head, base, published, ours: here, merged, target })) incomplete = (inTheWay(git, target).length && waitingText(git, shared)) || 'the new files could not be downloaded; gojo sync tries again';
        } catch (error) { incomplete = error.message; }
        keepFolders(clone);
        const moved = new Set(renamed.filter(([from]) => theirs.has(from)).flat());
        const count = { added: changed.filter((p) => !theirs.has(p) && !moved.has(p)).length, deleted: changed.filter((p) => !merged.has(p) && !moved.has(p)) };
        return { commit, ...count, changed: changed.length - count.added - count.deleted.length - moved.size, renamed: renamed.filter(([from]) => moved.has(from)), ignored, claimed, incomplete, rewritten, left: clashText(git, tip || 'HEAD', [folder]), folder, ref: shared.ref };
      };
      if (!changed.length && !claimed) {
        setIndexFolder(git, folder, here);
        return finish(tip, null);
      }
      assertPublishable(git, changed.filter((p) => merged.has(p)).map((p) => [p, merged.get(p)]), shared.maxFileMiB, checked);
      const index = claimed ? storeBlob(git, claimsWith(readClaims(git, originRef(shared)).doc, folder, keys[0])) : null;
      const tree = treeWith(git, tip, folder, merged, index);
      const commit = git.must(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', commitMessage(git, shared, message, { base, head, changed: changed.length })], 'could not commit').trim();
      // Before the push: should gojo die right after it, the index already says which versions our files are.
      setIndexFolder(git, folder, here);
      const { sent, raced, reason, unknown } = send(git, shared, commit, tip);
      if (sent) return finish(commit, commit);
      if (unknown) throw new UserError(`the push to ${maskGitUrl(shared.repo)} was cut off (${reason}), so gojo cannot tell whether it arrived. Your files are as you left them; run gojo artifacts publish again when the server answers: it publishes nothing twice`);
      setIndexFolder(git, folder, staged);
      if (!raced) throw new UserError(`nothing was published: the push to ${maskGitUrl(shared.repo)} failed: ${reason}`);
      last = reason;
      sleep(100 * (attempt + 1));
    }
    throw new UserError(`nothing was published: teammates published at the same moment ${RETRIES + 1} times (${last}); try again in a moment`);
  });
}

// ── the way out of a conflict ───────────────────────────────────────────────

/** The team's files that a name of the user's means: a file or a folder, by its path from here, its name in the repository, or its name in the folder. */
function filesNamed(shared, theirs, name) {
  const top = path.join(realpathLoose(shared.clone), path.sep);
  const from = realpathLoose(path.resolve(name));
  const names = [from.startsWith(top) ? from.slice(top.length) : null, name, `${shared.folder}/${name}`].filter(Boolean)
    .map((p) => path.posix.normalize(p.split(path.sep).join('/')).replace(/\/$/, ''));
  for (const p of names) {
    const found = [...theirs.keys()].filter((file) => file === p || file.startsWith(`${p}/`));
    if (found.length) return found;
  }
  throw new UserError(`nothing was changed: the team has no ${plain(name)} in ${shared.folder}/ on ${shared.ref}`);
}

/**
 * Replace files of this workspace's folder by the team's newest version, which
 * is what the next publish compares them with: [{ path, kept }], where `kept` is
 * the copy of what was here, if that was something else.
 */
export function takeArtifacts(ws, domain, names) {
  const shared = requireArtifacts(ws, domain);
  const { folder, clone } = shared;
  const link = linkState(ws, shared, domain);
  if (link.state !== 'link') throw new UserError(`nothing was changed: ${link.text}`);
  return withCloneLock(clone, () => {
    const git = cloneGit(clone, { prompt: true });
    assertReady(git, shared, 'nothing was changed');
    const locked = waitForGit(clone);
    if (locked) throw new UserError(`nothing was changed: ${locked}`);
    fetchClone(git, shared);
    assertDeclaredBranch(git, shared);
    const tip = git.commit(originRef(shared));
    const theirs = treeFolder(git, tip, folder);
    const wanted = new Set(names.flatMap((name) => filesNamed(shared, theirs, name)));
    const { files: left } = clashes(git, tip);
    const out = [...wanted].filter((p) => left.has(p));
    if (out.length) throw new UserError(`nothing was changed: ${clashText(git, tip, [folder])}`);
    const other = [...wanted].filter((p) => !FILE.test(theirs.get(p).mode));
    if (other.length) throw new UserError(`nothing was changed: these are not files in the repository:${list(other)}`);
    return replaceFiles(git, [...wanted].map((p) => ({ path: p, ...theirs.get(p) })), path.join(clone, '.git', 'gojo-kept', new Date().toISOString().replace(/[:.]/g, '-')));
  });
}
