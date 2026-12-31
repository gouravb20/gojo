// The local `gojo` branch of a main clone: the reference branch's files plus
// team docs in gojo-docs/. It exists on this machine only. Nothing here pushes,
// and domain.json and the lock keep naming the reference branch, because both
// are shared and a teammate cannot resolve a branch that exists in one clone.
//
// The state is two values in the clone's own Git config, so committed workspace
// content cannot turn it on and it disappears with the clone: gojo.branchBase, the
// reference branch, and gojo.branchRoot, the commit that created the branch. Every
// commit descending from a root is local-only: the lock, gitlinks and pull
// requests refuse it, also after --untrack.
//
// Invariant: the tree of `gojo` without gojo-docs/ equals the tree of its base
// commit: the reference commit that gojo's last merge (or the creation) took its
// files from, which must be on origin/<reference branch>. While it
// holds, "the commit this clone contains" is that base commit, and that is what
// the lock, drift checks and publish read (contentCommit). When it does not
// hold nothing moves, and the clone's own HEAD is reported as drift.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const GOJO_BRANCH = 'gojo';
// Always the full name: a tag called `gojo` must not be picked instead.
export const GOJO_REF = `refs/heads/${GOJO_BRANCH}`;
export const DOCS_DIR = 'gojo-docs';
const CONFIG_KEY = 'gojo.branchBase';
const ROOT_KEY = 'gojo.branchRoot';
const NO_PUSH = 'gojo-is-local-only';
const ATTRIBUTES = '* -text -filter -ident -working-tree-encoding\n';
const README = `# Team docs

Markdown and Mermaid notes about this repository, kept by gojo on a local
\`${GOJO_BRANCH}\` branch. They are not part of the repository's own branches.

Edit them in a docs worktree: \`gojo start <task> --repos <group/repo> --docs --local\`,
then \`gojo finish <task> --apply\`.
`;
const IDENTITY = { GIT_AUTHOR_NAME: 'gojo', GIT_AUTHOR_EMAIL: 'gojo@localhost', GIT_COMMITTER_NAME: 'gojo', GIT_COMMITTER_EMAIL: 'gojo@localhost' };
const MAX_FILE = 1024 * 1024;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_PATH = 100; // UTF-16 units from the repository root: leaves room for a Windows checkout path

const git = (dest, args, options = {}) => spawnSync('git', ['--no-optional-locks', '-C', dest, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
const text = (dest, args, options) => {
  const r = git(dest, args, options);
  return r.status === 0 ? (r.stdout || '').trim() : null;
};
const must = (dest, args, options) => {
  const r = git(dest, args, options);
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `git ${args[0]} failed`).trim().split('\n')[0].slice(0, 200));
  return (r.stdout || '').trim();
};
const commitOf = (dest, rev) => text(dest, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]);
const isAncestor = (dest, a, b) => git(dest, ['merge-base', '--is-ancestor', a, b]).status === 0;
const folded = (name) => name.normalize('NFC').toLowerCase();

/** The reference branch this clone's gojo branch follows, or null when it never had one. */
export const gojoBase = (dest) => text(dest, ['config', '--local', '--get', CONFIG_KEY]) || null;

const currentBranch = (dest) => (text(dest, ['symbolic-ref', '-q', 'HEAD']) || '').replace(/^refs\/heads\//, '');

const roots = (dest) => (text(dest, ['config', '--local', '--get-all', ROOT_KEY]) || '').split('\n').filter((oid) => /^[0-9a-f]{40,64}$/.test(oid));

/** True when `commit` descends from a commit gojo created here for the local branch. */
export const isLocalOnly = (dest, commit) => Boolean(commit) && roots(dest).some((root) => isAncestor(dest, root, commit));

/** Make a plain `git push` of this branch fail, whatever push.* settings the user has. */
export const blockPush = (dest, branch) => text(dest, ['config', '--local', `branch.${branch}.pushRemote`, NO_PUSH]);

/** Entries of one tree object: [{ mode, type, oid, name }]. Trees only, no file contents. */
function rootEntries(dest, treeish) {
  // latin1 keeps every byte of a name that is not UTF-8 (see writeCommit).
  const r = git(dest, ['ls-tree', '-z', '--full-tree', treeish], { encoding: 'latin1' });
  if (r.status !== 0) return null;
  return r.stdout.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    return { mode, type, oid, name: line.slice(tab + 1) };
  });
}

const serialize = (entries) => entries.map((e) => `${e.mode} ${e.type} ${e.oid}\t${e.name}`);
const withoutDocs = (entries) => entries.filter((e) => e.name !== DOCS_DIR);
const docsEntry = (entries) => entries.find((e) => e.name === DOCS_DIR) || null;

/** The oid of gojo-docs/ in a commit, or null. */
export const docsTree = (dest, commit) => docsEntry(rootEntries(dest, commit) || [])?.oid || null;

/** True when two commits have the same files outside gojo-docs/. */
export function sameOutsideDocs(dest, a, b) {
  const [left, right] = [rootEntries(dest, a), rootEntries(dest, b)];
  return Boolean(left && right) && serialize(withoutDocs(left)).join('\0') === serialize(withoutDocs(right)).join('\0');
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i;
const DOC_FILE = /\.(md|markdown|mmd|mermaid)$/i;

/** What is wrong with a gojo-docs/ tree, or null: Markdown and Mermaid files with names every OS can check out. */
export function docsProblem(dest, commit, { sizes = false } = {}) {
  const root = rootEntries(dest, commit);
  if (!root) return 'its files could not be read';
  const docs = docsEntry(root);
  if (!docs || docs.type !== 'tree') return `${DOCS_DIR}/ is missing or is not a folder`;
  if (root.some((e) => e.name !== DOCS_DIR && folded(e.name) === DOCS_DIR)) return `another entry is named like ${DOCS_DIR}`;
  const listed = git(dest, ['ls-tree', '-r', '-z', '--full-tree', ...(sizes ? ['-l'] : []), commit, '--', DOCS_DIR]);
  if (listed.status !== 0) return `${DOCS_DIR}/ could not be read`;
  const attributes = must(dest, ['hash-object', '--stdin', '--no-filters'], { input: ATTRIBUTES });
  const seen = new Map();
  let attributesFound = false;
  let total = 0;
  for (const line of listed.stdout.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, , oid, size] = line.slice(0, tab).split(/\s+/);
    const name = line.slice(tab + 1);
    if (name === `${DOCS_DIR}/.gitattributes`) {
      if (mode !== '100644' || oid !== attributes) return `${name} was changed; restore the content gojo wrote`;
      attributesFound = true;
      continue;
    }
    const shown = JSON.stringify(name);
    if (mode !== '100644') return `${shown} is not a regular, non-executable file`;
    if (!DOC_FILE.test(name)) return `${shown} is not Markdown (.md, .markdown) or Mermaid (.mmd, .mermaid)`;
    if (name.includes('�') || name !== name.normalize('NFC')) return `${shown} is not a normalized UTF-8 name`;
    if (name.length > MAX_PATH) return `${shown} is longer than ${MAX_PATH} characters`;
    const parts = name.split('/');
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      // eslint-disable-next-line no-control-regex
      if (part.startsWith('.') || /[<>:"\\|?*\x00-\x1f\x7f]/.test(part) || /[. ]$/.test(part) || WINDOWS_RESERVED.test(part)) return `${shown} has a name that does not work on every OS`;
      const prefix = parts.slice(0, i + 1).join('/');
      const before = seen.get(folded(prefix));
      if (before !== undefined && before !== prefix) return `${shown} differs from ${JSON.stringify(before)} only by letter case`;
      seen.set(folded(prefix), prefix);
    }
    if (sizes) {
      const bytes = Number(size);
      if (!Number.isFinite(bytes) || bytes > MAX_FILE) return `${shown} is larger than 1 MiB`;
      total += bytes;
    }
  }
  if (!attributesFound) return `${DOCS_DIR}/.gitattributes is missing`;
  return total > MAX_TOTAL ? `${DOCS_DIR}/ is larger than 4 MiB` : null;
}

/**
 * The reference commit under a gojo commit, read from gojo's own commits: the
 * second parent of the newest merge, else the parent of the creation commit. Not
 * `git merge-base`: after the declared branch changes, that finds commits of the
 * old branch whose files are not the ones here. A merge made by hand counts only
 * when it merged origin/<followed branch>, or origin/<`leaving`>, the branch about
 * to be followed (a renamed branch keeps its commits there); any other one is a commit on gojo,
 * which the caller's comparison with the base then reports.
 */
function recordedBase(dest, head, { leaving = '', nested = false } = {}) {
  const made = new Set(roots(dest));
  const reference = [gojoBase(dest), leaving].filter(Boolean).map((name) => `refs/remotes/origin/${name}`);
  // Bounded: gojo's own commits come first, and a reference branch can have millions.
  const chain = git(dest, ['rev-list', '--first-parent', '--max-count=20000', '--format=%H%x09%P%x09%ce', head]);
  if (chain.status !== 0) return null;
  for (const line of chain.stdout.split('\n')) {
    if (!line.includes('\t')) continue; // rev-list's own "commit <oid>" lines
    const [oid, parents, committer] = line.split('\t');
    const [first, second] = parents.split(' ');
    if (second && isLocalOnly(dest, second)) {
      // Docs branches and gojo merged into each other by hand: the newer base may be on the other side.
      const other = nested ? null : recordedBase(dest, second, { leaving, nested: true });
      if (other && sameOutsideDocs(dest, head, other)) return other;
    } else if (second && (committer === IDENTITY.GIT_COMMITTER_EMAIL || reference.some((ref) => isAncestor(dest, second, ref)))) return second;
    if (made.has(oid)) return first || null;
  }
  return null;
}

/** The reference commit under a local gojo commit, when some origin branch still has it, else null. */
export function publishedBase(dest, commit) {
  const base = isLocalOnly(dest, commit) ? recordedBase(dest, commit) : null;
  return base && text(dest, ['for-each-ref', '--count=1', '--format=%(refname)', '--contains', base, 'refs/remotes/origin']) ? base : null;
}

/**
 * Check a gojo commit against origin/<base>. Returns { base: <commit> } or { problem }.
 * `leaving`: the other reference branch gojo is about to follow; then the old
 * one may be renamed, deleted or rewritten; only gojo's own content must be sound.
 */
export function inspectGojo(dest, base, commit = GOJO_REF, { leaving = '' } = {}) {
  const head = commitOf(dest, commit);
  if (!head) return { problem: `there is no local ${GOJO_BRANCH} branch` };
  const upstream = commitOf(dest, `refs/remotes/origin/${base}`);
  if (!upstream && !leaving) return { problem: `origin/${base} missing (if the declared branch changed, run gojo repo branch <group/repo> --apply)` };
  const baseCommit = isLocalOnly(dest, head) ? recordedBase(dest, head, { leaving }) : null;
  if (!baseCommit) return { problem: `${GOJO_BRANCH} was not created by gojo` };
  if (!leaving && !isAncestor(dest, baseCommit, upstream)) return { problem: `${GOJO_BRANCH} was built on ${baseCommit.slice(0, 12)}, which is no longer on origin/${base} (the branch was rewritten)` };
  if (!sameOutsideDocs(dest, head, baseCommit)) return { problem: `${GOJO_BRANCH} differs from origin/${base} outside ${DOCS_DIR}/ (a commit was made on it)` };
  const docs = docsProblem(dest, head);
  return docs ? { problem: `${GOJO_BRANCH}: ${docs}` } : { base: baseCommit, head };
}

/** { base, problem?, commit? } when this clone is on its gojo branch, else null. */
export function gojoCheckout(dest, declaredRef = null) {
  const base = gojoBase(dest);
  if (!base || currentBranch(dest) !== GOJO_BRANCH) return null;
  const found = inspectGojo(dest, base, GOJO_REF, { leaving: declaredRef && declaredRef !== base ? declaredRef : '' });
  return found.problem ? { base, problem: found.problem } : { base, commit: found.base, head: found.head };
}

/** Why this clone's HEAD must not be recorded in a shared file, or null. */
export function localHeadProblem(dest) {
  const state = gojoCheckout(dest);
  if (state) return state.problem || null;
  return isLocalOnly(dest, commitOf(dest, 'HEAD')) ? `HEAD is a local ${GOJO_BRANCH} commit; check out the declared branch, or ${GOJO_BRANCH}` : null;
}

/** The reference-branch commit this clone contains: HEAD, or the base commit when it is on a sound gojo branch. */
export function contentCommit(dest) {
  return gojoCheckout(dest)?.commit || commitOf(dest, 'HEAD');
}

function writeCommit(dest, entries, parents, message, env = IDENTITY) {
  // --missing: these are partial clones, and a tree may name files that were never downloaded.
  const tree = must(dest, ['mktree', '-z', '--missing'], { input: Buffer.from(serialize(entries).map((line) => `${line}\0`).join(''), 'latin1') });
  return must(dest, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], { env: { ...process.env, ...IDENTITY, ...env } });
}

const baseEntries = (dest, commit) => {
  const entries = rootEntries(dest, commit);
  if (!entries) throw new Error('the reference branch could not be read');
  if (entries.some((e) => folded(e.name) === DOCS_DIR)) throw new Error(`the repository has its own ${DOCS_DIR}`);
  return entries;
};

const fastForward = (dest, commit) => must(dest, ['-c', 'submodule.recurse=false', 'merge', '--ff-only', '--no-stat', '-q', commit]);

/** Merge reference-branch commit `target` into the checked-out gojo branch. Built from trees, so it cannot conflict. */
export function mergeBase(dest, state, target) {
  const docs = docsEntry(rootEntries(dest, state.head));
  const merged = writeCommit(dest, [...baseEntries(dest, target), docs], [state.head, target], `gojo: merge ${state.base} ***NO_CI*** [skip ci]`);
  fastForward(dest, merged);
}

/** Put the docs of `taskHead` on the checked-out gojo branch as one commit. Returns it. */
export function commitDocs(dest, state, taskHead, slug) {
  const [name, email] = (text(dest, ['log', '-1', '--format=%an%x00%ae', taskHead]) || '').split('\0');
  const docs = docsEntry(rootEntries(dest, taskHead));
  const commit = writeCommit(dest, [...withoutDocs(rootEntries(dest, state.head)), docs], [state.head],
    `gojo: docs from task ${slug} ***NO_CI*** [skip ci]`, name && email ? { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email } : {});
  fastForward(dest, commit);
  return commit;
}

function cleanProblem(dest) {
  const status = git(dest, ['status', '--porcelain', '--untracked-files=normal']);
  if (status.status !== 0) return 'cannot read the working tree';
  return status.stdout.trim() ? 'uncommitted changes' : null;
}

/** What `gojo repo branch` would do to one clone: { action: create|switch|retarget|none|skip, reason? }. Reads only. */
export function planGojoBranch(dest, ref) {
  const skip = (reason) => ({ action: 'skip', reason });
  if (!ref) return skip('no declared ref');
  if (ref === GOJO_BRANCH) return skip(`the declared ref is already named ${GOJO_BRANCH}`);
  const dirty = cleanProblem(dest);
  const state = gojoCheckout(dest, ref);
  if (state) {
    if (state.problem) return skip(state.problem);
    if (dirty && state.base !== ref) return skip(dirty);
    if (state.base === ref) return { action: 'none' };
    const target = commitOf(dest, `refs/remotes/origin/${ref}`);
    return target ? { action: 'retarget', state, target } : skip(`origin/${ref} missing`);
  }
  if (dirty) return skip(dirty);
  const branch = currentBranch(dest);
  if (branch && branch !== ref) return skip(`on branch ${branch}, declared ref ${ref}`);
  const head = commitOf(dest, 'HEAD');
  const upstream = commitOf(dest, `refs/remotes/origin/${ref}`);
  if (!upstream) return skip(`origin/${ref} missing`);
  if (!head || !isAncestor(dest, head, upstream)) return skip(`HEAD is not on origin/${ref}`);
  const inTheWay = fs.readdirSync(dest).filter((name) => folded(name) === DOCS_DIR);
  if (commitOf(dest, GOJO_REF)) {
    // Checked against the branch it last followed; the switch then merges `head`.
    const followed = gojoBase(dest) || ref;
    const found = inspectGojo(dest, followed, GOJO_REF, { leaving: followed !== ref ? ref : '' });
    if (found.problem) return skip(`the existing local branch is not usable: ${found.problem}`);
    // The clone is clean, so what is left in gojo-docs/ is ignored files (.DS_Store).
    if (inTheWay.some((name) => name !== DOCS_DIR || !fs.lstatSync(`${dest}/${name}`).isDirectory())) return skip(`a file or folder named like ${DOCS_DIR} is in the way`);
    try { baseEntries(dest, head); } catch (e) { return skip(e.message); }
    return { action: 'switch', head, merge: followed !== ref || !isAncestor(dest, head, found.base) };
  }
  if (inTheWay.length) return skip(`a file or folder named ${DOCS_DIR} already exists`);
  try { baseEntries(dest, head); } catch (e) { return skip(e.message); }
  return { action: 'create' };
}

/** Create or re-enter the gojo branch. The caller holds the follow lock. */
export function applyGojoBranch(dest, ref) {
  const plan = planGojoBranch(dest, ref);
  if (plan.action === 'create') {
    const head = commitOf(dest, 'HEAD');
    const blob = (input) => must(dest, ['hash-object', '-w', '--stdin', '--no-filters'], { input });
    const docs = must(dest, ['mktree'], { input: `100644 blob ${blob(ATTRIBUTES)}\t.gitattributes\n100644 blob ${blob(README)}\tREADME.md\n` });
    const first = writeCommit(dest, [...baseEntries(dest, head), { mode: '040000', type: 'tree', oid: docs, name: DOCS_DIR }], [head], 'gojo: create ***NO_CI*** [skip ci]');
    // The root is recorded first: from here on no guard can miss these commits.
    must(dest, ['config', '--local', '--add', ROOT_KEY, first]);
    must(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', '--no-track', '-b', GOJO_BRANCH, first]);
  } else if (plan.action === 'switch') {
    must(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', '--no-overwrite-ignore', GOJO_BRANCH, '--']);
    // Never move the clone back to older code than it had.
    if (plan.merge) mergeBase(dest, { base: ref, head: commitOf(dest, GOJO_REF) }, plan.head);
  } else if (plan.action === 'retarget') {
    mergeBase(dest, { base: ref, head: plan.state.head }, plan.target);
  } else return plan;
  must(dest, ['config', '--local', CONFIG_KEY, ref]);
  // A plain `git push` from this clone must not publish the branch by accident.
  blockPush(dest, GOJO_BRANCH);
  return plan;
}

/** Leave the gojo branch: back to the reference branch at the same base commit. The branch and its docs stay. */
export function planUntrack(dest) {
  const state = gojoCheckout(dest);
  if (!state) return { action: 'none' };
  const reason = state.problem || cleanProblem(dest);
  if (reason) return { action: 'skip', reason };
  const local = commitOf(dest, `refs/heads/${state.base}`);
  // A clone made from the lock can be older than its own local reference branch: go back detached.
  if (local && !isAncestor(dest, local, state.commit) && isAncestor(dest, local, `refs/remotes/origin/${state.base}`)) return { action: 'untrack', state, detach: true };
  if (local && !isAncestor(dest, local, state.commit)) return { action: 'skip', reason: `local ${state.base} has commits that are not in ${GOJO_BRANCH}` };
  return { action: 'untrack', state, local };
}

export function applyUntrack(dest) {
  const plan = planUntrack(dest);
  if (plan.action !== 'untrack') return plan;
  const { state, local, detach } = plan;
  if (detach) must(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', '--detach', state.commit]);
  else if (local) {
    must(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', state.base, '--']);
    fastForward(dest, state.commit);
  } else {
    must(dest, ['-c', 'submodule.recurse=false', 'checkout', '-q', '--no-track', '-b', state.base, state.commit]);
    must(dest, ['branch', '-q', `--set-upstream-to=origin/${state.base}`, state.base]);
  }
  return plan;
}

/** Why a code task must not ship: it contains gojo-branch commits, which would carry local docs to origin. */
export function codeTaskProblem(worktree, head) {
  if (!head || !roots(worktree).length) return null;
  if (isLocalOnly(worktree, head)) return `this branch contains commits from the local ${GOJO_BRANCH} branch; rebuild it from the declared branch`;
  const base = gojoBase(worktree);
  if (!docsTree(worktree, head) || (base && docsTree(worktree, `refs/remotes/origin/${base}`))) return null;
  return `this branch adds ${DOCS_DIR}/, which belongs on the local ${GOJO_BRANCH} branch (gojo start --docs --local)`;
}

/** Whether the local branch holds docs beyond the files gojo created. */
export const hasDocs = (dest) => {
  const root = roots(dest).pop();
  return Boolean(root && commitOf(dest, GOJO_REF) && docsTree(dest, GOJO_REF) !== docsTree(dest, root));
};
export { commitOf, isAncestor };
