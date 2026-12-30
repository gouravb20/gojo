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
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';
import { sleep } from './cli/output.mjs';
import { maskGitUrl, maskTextUrls } from './core/git.mjs';
import {
  assertDeclaredBranch, claimsWith, CLAIMS_FILE, cloneGit, fetchClone, folderClaim, originRef, plain, readClaims, sparseFolders,
  withCloneLock, workspaceKey,
} from './org-artifacts-clone.mjs';
import { keepFolders, linkState, requireArtifacts } from './org-artifacts.mjs';
import { credentialFileReason, secretFindings } from './superproject.mjs';

const RETRIES = 3;
const PUSH_TIMEOUT_MS = 10 * 60 * 1000;
const LISTED = 10;
const FILE = /^100/;
const same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const list = (items) => `${items.slice(0, LISTED).map((item) => `\n  - ${plain(item)}`).join('')}${items.length > LISTED ? `\n  - ... and ${items.length - LISTED} more` : ''}`;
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

function withTemporaryIndex(git, fn) {
  const index = path.join(git.dir, '.git', `gojo-index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try { return fn(index); } finally { for (const file of [index, `${index}.lock`]) fs.rmSync(file, { force: true }); }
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

function snapshot(git, shared) {
  const { folder, maxFileMiB } = shared;
  // Refuse a huge new file before Git copies it into the clone.
  const listed = git.must(['ls-files', '-z', '--others', '--exclude-standard', '--', folder], 'could not list the files to publish').split('\0').filter(Boolean);
  const large = listed.filter((rel) => { try { return fs.lstatSync(path.join(git.dir, rel)).size > maxFileMiB * 1024 * 1024; } catch { return false; } });
  if (large.length) throw tooLarge(large, maxFileMiB);
  return withTemporaryIndex(git, (index) => {
    // A copy of the real index: what is staged there for other folders stays there and is never read here.
    try { fs.copyFileSync(path.join(git.dir, '.git', 'index'), index); } catch { /* nothing was ever checked out */ }
    let r;
    for (let attempt = 0; attempt < 3; attempt++) { // a file may come or go while Git reads the folder
      r = git.run(['-c', 'core.safecrlf=false', '-c', 'advice.addEmbeddedRepo=false', 'add', '-A', '--', folder], { index });
      if (r.status === 0) return indexFolder(git, folder, index);
    }
    const reason = maskTextUrls((r.stderr || '').trim().split('\n').pop() || 'git add failed');
    if (/does not have a commit checked out/.test(r.stderr)) throw new UserError(`nothing was published: there is a Git repository inside ${folder}/ (${plain(reason)}); move it out, or delete its .git folder`);
    throw new UserError(`nothing was published: could not read ${folder}/ (${plain(reason)})`);
  });
}

/** Everything this publish would add to the repository: names, kinds, sizes and secrets, checked in the objects that are sent. */
function assertPublishable(git, added, maxFileMiB, checked) {
  const fresh = added.filter(([p, { oid }]) => !checked.has(`${oid} ${p}`));
  const of = (test) => fresh.filter(([, { mode }]) => test(mode)).map(([p]) => p);
  const links = of((mode) => mode === '120000');
  if (links.length) throw new UserError(`nothing was published: symbolic links are not shared; replace each with the file it leads to:${list(links)}`);
  const repositories = of((mode) => !FILE.test(mode) && mode !== '120000');
  if (repositories.length) throw new UserError(`nothing was published: a Git repository cannot be inside the artifacts; move it out, or delete its .git folder:${list(repositories)}`);
  if (!fresh.length) return;
  const sizes = git.must(['cat-file', '--batch-check=%(objectsize)'], 'could not check the files', { input: `${fresh.map(([, { oid }]) => oid).join('\n')}\n` }).trim().split('\n').map(Number);
  const large = fresh.filter((_, i) => sizes[i] > maxFileMiB * 1024 * 1024).map(([p]) => p);
  if (large.length) throw tooLarge(large, maxFileMiB);
  const findings = [];
  for (const [p, { oid }] of fresh) {
    const name = credentialFileReason(p);
    if (name) { findings.push(`${p}: ${name}`); continue; }
    findings.push(...secretFindings(p, git.must(['cat-file', 'blob', oid], `could not read ${plain(p)}`, { encoding: 'buffer' })));
  }
  if (findings.length) throw new UserError(`nothing was published: the secret scan found ${findings.length === 1 ? 'a problem' : `${findings.length} problems`}. Remove the secret (and replace it where it is used, if it is real):${list(findings)}`);
  for (const [p, { oid }] of fresh) checked.add(`${oid} ${p}`);
}

// ── base: the version our files come from ───────────────────────────────────

/** Every version of each file in the folder that the team published since `base`. */
function publishedVersions(git, base, tip, folder) {
  const versions = new Map();
  if (!tip) return versions;
  const tokens = git.must(['log', '-m', '--raw', '--no-abbrev', '--no-renames', '--format=', '-z', base ? `${base}..${tip}` : tip, '--', folder], 'could not read the history of the artifacts').split('\0');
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
 * published is the version the file on disk was made from.
 */
function baseFolder(git, base, tip, folder, staged) {
  const entries = treeFolder(git, base, folder);
  const versions = publishedVersions(git, base, tip, folder);
  for (const [p, entry] of staged) if (versions.get(p)?.has(entry.oid)) entries.set(p, entry);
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

function conflictError(shared, conflicts) {
  const first = `'${conflicts[0].replace(/'/g, `'\\''`)}'`;
  return new UserError(`nothing was published: you and a teammate changed the same part of ${files(conflicts.length)}:${list(conflicts)}
Your files are as you left them. For each one: keep a copy of yours, take the team's version, put your change into it, then publish again. This takes the team's version:
  git -C ${shared.clone} checkout origin/${shared.ref} -- ${first}`);
}

// ── after the push: moving the clone ────────────────────────────────────────

/** Local files Git does not track that the step from one tree to another would write over (read-tree does not spare ignored ones). */
function untrackedInTheWay(git, from, to) {
  const added = git.must(['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--diff-filter=A', from, to], 'could not compare the artifacts').split('\0').filter(Boolean);
  if (!added.length) return false;
  const known = new Set(git.must(['ls-files', '-z'], 'could not read the artifacts index').split('\0'));
  return added.some((rel) => {
    if (known.has(rel)) return false;
    try { fs.lstatSync(path.join(git.dir, rel)); return true; }
    catch (error) { return error.code === 'ENOTDIR'; } // a file where a folder must come
  });
}

function step(git, from, to) {
  if (from === to) return true;
  if (untrackedInTheWay(git, from, to)) return false;
  return git.run(['read-tree', '-m', '-u', from, to]).status === 0;
}

/**
 * Bring the clone to `target`: first this folder (teammates' changes to it),
 * then everything else. Git checks each file before writing and refuses as a
 * whole when one has local changes; then the clone stays where it is, and the
 * index still tells the next publish which versions our files come from.
 */
function advance(git, shared, { head, base, ours, merged, target }) {
  if (!target) return true;
  git.run(['update-index', '-q', '--refresh']);
  const { folder } = shared;
  const mine = treeWith(git, base, folder, ours);
  const both = treeWith(git, base, folder, merged);
  if (!step(git, mine, both)) return false;
  if (!step(git, both, git.must(['rev-parse', `${target}^{tree}`], 'could not read the published commit').trim())) return false;
  // Commits someone made here by hand are now one published commit (this folder) and
  // uncommitted changes (other folders). Keep them reachable.
  if (head && !git.isAncestor(head, target)) git.run(['update-ref', `refs/gojo/replaced/${head.slice(0, 12)}`, head]);
  return git.run(['update-ref', '-m', 'gojo artifacts publish', 'HEAD', target, head || '0'.repeat(40)]).status === 0;
}

// ── publish ─────────────────────────────────────────────────────────────────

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

/** Commit and push one prepared tree. Returns { sent, raced, reason }; the origin ref is fresh afterwards. */
function send(git, shared, commit, tip) {
  const push = git.run(['-c', 'push.recurseSubmodules=no', 'push', '-q', '--no-follow-tags', 'origin', `${commit}:refs/heads/${shared.ref}`], { timeout: PUSH_TIMEOUT_MS });
  if (push.status === 0) return { sent: true };
  const reason = refusal(push.error?.message || push.stderr);
  try { fetchClone(git, shared); } catch (error) { return { sent: false, raced: false, reason: `${reason}; ${error.message}` }; }
  const now = git.commit(originRef(shared));
  if (now && git.isAncestor(commit, now)) return { sent: true }; // it arrived, only the answer did not
  return { sent: false, reason, raced: now !== tip || /cannot lock ref|failed to update ref|fetch first|non-fast-forward/i.test(push.stderr || '') };
}

/**
 * Publish this workspace's folder. Returns { commit, changed, claimed,
 * incomplete, folder, ref }: commit null when there was nothing to publish,
 * incomplete when the clone could not move to the newest commit. Throws
 * UserError; then nothing was published and every local file is as it was.
 */
export function publishArtifacts(ws, domain, { message = '' } = {}) {
  const shared = requireArtifacts(ws, domain);
  const { folder, clone } = shared;
  const link = linkState(ws, shared, domain);
  if (link.state !== 'link') throw new UserError(`nothing was published: ${link.text}`);
  const key = workspaceKey(ws);
  if (!key) throw new UserError(`nothing was published: this workspace has no origin, and ${folder}/ is claimed with the address of the workspace repository. Add it first: git remote add origin <url>`);
  return withCloneLock(clone, () => {
    const git = cloneGit(clone, { prompt: true });
    if (git.text(['symbolic-ref', '-q', 'HEAD']) !== `refs/heads/${shared.ref}`) throw new UserError(`nothing was published: the clone at ${clone} is not on ${shared.ref}; run gojo sync`);
    if (!sparseFolders(git).includes(folder)) throw new UserError(`nothing was published: ${folder}/ is not checked out in ${clone}; run gojo sync`);
    if (git.text(['ls-files', '-u'])) throw new UserError(`nothing was published: the clone at ${clone} has an unfinished merge; finish or abort it there`);
    if (git.text(['var', 'GIT_COMMITTER_IDENT']) === null || git.text(['var', 'GIT_AUTHOR_IDENT']) === null) throw new UserError('nothing was published: Git does not know who you are; set user.name and user.email (git config --global)');
    fetchClone(git, shared);
    assertDeclaredBranch(git, shared);
    const staged = indexFolder(git, folder);
    const ours = snapshot(git, shared);
    const checked = new Set();
    let last = '';
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      const tip = git.commit(originRef(shared));
      const head = git.commit('HEAD');
      const base = (tip && head && git.text(['merge-base', head, tip])) || null;
      // Read again on every attempt: another workspace may have claimed the folder just now.
      const claim = folderClaim(git, originRef(shared), folder, key);
      if (['other', 'invalid'].includes(claim.state)) throw new UserError(`nothing was published: ${claim.text}`);
      const from = baseFolder(git, base, tip, folder, staged);
      const theirs = treeFolder(git, tip, folder);
      if (!ours.size && from.size) {
        throw new UserError(`nothing was published: ${folder}/ is empty here, and publishing that would delete ${files(from.size)} for everyone. To get them back: git -C ${clone} checkout HEAD -- ${folder}`);
      }
      const { merged, conflicts } = mergeFolder(git, from, ours, theirs);
      if (conflicts.length) throw conflictError(shared, conflicts);
      const changed = [...new Set([...merged.keys(), ...theirs.keys()])].filter((p) => !same(merged.get(p), theirs.get(p)));
      const claimed = claim.state === 'free' && merged.size > 0;
      const finish = (target, commit) => {
        const complete = advance(git, shared, { head, base, ours, merged, target });
        keepFolders(clone);
        return { commit, changed: changed.length, claimed, incomplete: !complete, folder, ref: shared.ref };
      };
      if (!changed.length && !claimed) {
        setIndexFolder(git, folder, ours);
        return finish(tip, null);
      }
      assertPublishable(git, changed.filter((p) => merged.has(p)).map((p) => [p, merged.get(p)]), shared.maxFileMiB, checked);
      const index = claimed ? storeBlob(git, claimsWith(readClaims(git, originRef(shared)).doc, folder, key)) : null;
      const tree = treeWith(git, tip, folder, merged, index);
      const commit = git.must(['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', commitMessage(git, shared, message, { base, head, changed: changed.length })], 'could not commit').trim();
      // Before the push: should gojo die right after it, the index already says which versions our files are.
      setIndexFolder(git, folder, ours);
      const { sent, raced, reason } = send(git, shared, commit, tip);
      if (sent) return finish(commit, commit);
      setIndexFolder(git, folder, staged);
      if (!raced) throw new UserError(`nothing was published: the push to ${maskGitUrl(shared.repo)} failed: ${reason}`);
      last = reason;
      sleep(100 * (attempt + 1));
    }
    throw new UserError(`nothing was published: teammates published at the same moment ${RETRIES + 1} times (${last}); try again in a moment`);
  });
}
