// The branch of a docs session, here and on origin: whether it is really this
// session's, what a teammate added to it, and which commits would be sent.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shellQuote } from '../agent.mjs';
import { fail } from '../cli/output.mjs';
import { gitAnswer, gitText, maskTextUrls } from '../core/git.mjs';
import { readSecrets } from '../core/secrets.mjs';
import { isContextFile } from '../docs-rules.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
import { maskSecrets } from '../superproject.mjs';
import { redactString } from '../trust.mjs';
import { adoptDocsWorktree, originBranches, refreshBranches } from '../worktrees/workspace-repository.mjs';
import { homeOf, sessionWorktree } from './docs-session.mjs';
import { baseBranch, branchPullRequests } from './finish-plan.mjs';
import { writeTaskRecord } from './record.mjs';

// submodule.recurse off: the main clones are submodules of the workspace, and nothing here may reach into them.
const git = (cwd, args) => spawnSync('git', ['-C', cwd, '-c', 'submodule.recurse=false', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const lines = (cwd, args, label) => {
  const r = git(cwd, ['--no-optional-locks', ...args]);
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.error?.message || '').trim()).slice(-400)}`);
  return (r.stdout || '').split('\0').filter(Boolean);
};
// What these say decides what is pushed or removed, so they ask with gitAnswer: a Git that failed has not said no.
const commitOf = (cwd, rev) => (rev ? gitAnswer(cwd, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]) : null);
const hasCommit = (cwd, commit) => commitOf(cwd, commit) !== null;
const isAncestor = (cwd, older, newer) => gitAnswer(cwd, ['merge-base', '--is-ancestor', older, newer]) !== null;
const commitsOf = (cwd, args) => gitAnswer(cwd, ['rev-list', ...args, '--']).split('\n').filter(Boolean);
const shown = (file) => JSON.stringify(file).slice(1, -1);
const some = (list, max = 5) => `${list.slice(0, max).map(shown).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;

export const teamOf = (record) => baseBranch(homeOf(record).baseRef);
/** What the record knows of this session's own pushes. */
export const recordedPush = (home) => Boolean(home.finish?.pushedAt || home.pr || home.sentHead);

/** The commits this session sent: finish.head is written right before the push, sentHead after everything. */
const sentCommits = (home) => (recordedPush(home) ? [home.sentHead, home.finish?.head].filter(Boolean) : []);

/** Whether this session's branch and `tip` share a commit the team branch does not have: then they are one branch. */
function sharesWork(ws, record, tip) {
  if (!hasCommit(ws, tip)) return false;
  const own = commitOf(ws, `refs/heads/${record.branch}`) || commitOf(ws, homeOf(record).sentHead); // the branch may be deleted here
  const common = own && gitAnswer(ws, ['merge-base', own, tip]);
  const team = commitOf(ws, `refs/remotes/origin/${teamOf(record)}`) || commitOf(ws, homeOf(record).baseCommit);
  return Boolean(common && team) && !isAncestor(ws, common, team);
}

/**
 * Whether the branch on origin, at `tip`, is this session's: { own, problem }.
 * That it was pushed once proves nothing: names are the same for everybody, and
 * a name is free again when the merged branch is deleted. No proof is not ours.
 */
function ownsBranch(ws, record, tip) {
  const home = homeOf(record);
  if (sentCommits(home).includes(tip) || sharesWork(ws, record, tip)) return { own: true, problem: null };
  if (!home.pr) return { own: false, problem: null };
  // After a merge commit nothing is unshared any more, and a teammate may have rewritten the branch: the pull request knows its head.
  const { saved, pullRequests, problem } = branchPullRequests(ws, record, WORKSPACE_REF);
  if (problem) return { own: false, problem };
  return { own: pullRequests.some((pr) => pr.id === saved.id && pr.headRefOid === tip), problem: null };
}

/** Whether a pull request from a branch of this name is this session's. The recorded one always is; this is about the others. */
export const ownsPullRequest = (ws, record, origin) => (pr) => sentCommits(homeOf(record)).includes(pr.headRefOid)
  || (origin.pushed && ((Boolean(origin.tip) && pr.state === 'open') || sharesWork(ws, record, pr.headRefOid)));

/**
 * Ask origin about the team branch and the session's branch:
 *   { state: 'present' | 'absent' | 'unknown', reason, tip, pushed, foreign, next }
 * `pushed`: this session sent its branch before, and what origin has now is that
 * branch. `foreign`: origin has a branch of that name that is not known to be
 * this session's; `next` is the free name --apply takes.
 */
export function lookAtOrigin(ws, record) {
  const home = homeOf(record);
  if (home.cleanedAt) return { state: 'absent', reason: null, tip: null, pushed: true, foreign: false, next: null }; // finished: nothing to ask
  const found = refreshBranches(ws, [teamOf(record), record.branch]);
  if (found.problem) return { state: 'unknown', reason: `could not ask origin about branch ${record.branch}, so its state is unknown: ${found.problem}`, tip: null, pushed: recordedPush(home), foreign: false, next: null };
  const tip = found.tips.get(record.branch) || null;
  if (!tip) return { state: 'absent', reason: null, tip, pushed: recordedPush(home), foreign: false, next: null };
  const { own, problem } = ownsBranch(ws, record, tip);
  if (problem) return { state: 'unknown', reason: `the commits on origin/${record.branch} do not show whether that branch is still this session's, and the pull request could not be read: ${problem}`, tip: null, pushed: false, foreign: false, next: null };
  return { state: 'present', reason: null, tip, pushed: own, foreign: !own, next: own ? null : nextBranch(ws, record.branch) };
}

/** branch-2, branch-3, ...: the first that neither this clone nor origin has. */
function nextBranch(ws, branch) {
  const { names, problem } = originBranches(ws, branch);
  if (problem) fail(`could not look for a free branch name on origin: ${problem}`);
  for (let n = 2; n < 1000; n++) {
    const name = `${branch}-${n}`;
    const here = gitAnswer(ws, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${name}`]);
    if (!here && ![...names].some((taken) => taken === name || taken.startsWith(`${name}/`))) return name;
  }
  return fail(`no free branch name like ${branch}`);
}

/** Give the session's branch another name. The session keeps its own name. */
export function renameBranch(ws, record, name) {
  const renamed = git(ws, ['branch', '-m', record.branch, name]);
  if (renamed.status !== 0) fail(`could not rename branch ${record.branch} to ${name}: ${(renamed.stderr || '').trim().slice(-400)}`);
  followBranch(ws, record, name);
}

function followBranch(ws, record, name) {
  Object.assign(record, { branch: name, updated: new Date().toISOString() });
  writeTaskRecord(ws, record);
  adoptDocsWorktree(ws, { dest: sessionWorktree(ws, record), name: record.slug, branch: name, id: record.id, home: homeOf(record) });
}

/** The branch a rename led to that was cut off before the record was written, or null: the recorded one is gone and the worktree is on another. */
export function cutOffRename(ws, record) {
  const there = gitText(sessionWorktree(ws, record), ['branch', '--show-current']);
  return there && there !== record.branch && !commitOf(ws, `refs/heads/${record.branch}`) ? there : null;
}

export function settleRename(ws, record) {
  const there = cutOffRename(ws, record);
  if (there) followBranch(ws, record, there);
}

/** Delete the branch of a start that never got its worktree. False when it holds commits of its own, and stays. */
export function dropStartedBranch(ws, record) {
  git(ws, ['worktree', 'remove', '--force', sessionWorktree(ws, record)]); // forget the folder that is not there, and only that one
  const ref = `refs/heads/${record.branch}`;
  if (!commitOf(ws, ref)) return true;
  const start = homeOf(record).baseCommit;
  return hasCommit(ws, start) && isAncestor(ws, ref, start) && git(ws, ['branch', '-D', record.branch]).status === 0;
}

/**
 * What the team branch is missing of this session's docs although the pull
 * request was merged, as a sentence, or null when there is proof that nothing is:
 * the merged commit contains HEAD, or every file the session changed is the same
 * on the team branch. A merged commit that cannot be had proves nothing.
 */
export function lostDocs(ws, record, pr) {
  const worktree = sessionWorktree(ws, record);
  for (const ref of [pr.headRefOid, ...(pr.provider === 'github' ? [`refs/pull/${pr.id}/head`] : [])]) {
    if (hasCommit(worktree, pr.headRefOid)) break;
    spawnSync('git', ['-C', worktree, 'fetch', '-q', '--no-recurse-submodules', '--no-tags', '--no-write-fetch-head', 'origin', ref], { encoding: 'utf8', timeout: 120000 });
  }
  if (hasCommit(worktree, pr.headRefOid) && isAncestor(worktree, 'HEAD', pr.headRefOid)) return null;
  const merged = `pull request ${pr.id} was merged without this session's last commit`;
  const team = `refs/remotes/origin/${teamOf(record)}`;
  const start = commitOf(worktree, team) && gitAnswer(worktree, ['merge-base', team, 'HEAD']);
  if (!start) return `${merged}, and the docs could not be compared with ${teamOf(record)}`;
  const changed = (from, to) => lines(worktree, ['diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', from, to, '--'], 'could not compare the docs with the team branch');
  const differs = new Set(changed('HEAD', team));
  const lost = changed(start, 'HEAD').filter((file) => differs.has(file));
  return lost.length ? `${merged}, and on ${teamOf(record)} these files are missing or different: ${some(lost)}` : null;
}

// ── what a teammate added ───────────────────────────────────────────────────

const MARKER = /^(?:<{7}|>{7})(?: |\r?$)/;

/** Conflict markers in a text: { open, fenced } counts those outside and inside a code fence. */
function markersIn(text) {
  const found = { open: 0, fenced: 0 };
  let fence = null;
  for (const line of String(text || '').split('\n')) {
    if (MARKER.test(line)) found[fence ? 'fenced' : 'open'] += 1;
    const [, mark, rest] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) || [];
    if (!mark) continue;
    if (!fence) fence = mark;
    else if (mark[0] === fence[0] && mark.length >= fence.length && !rest.trim()) fence = null;
  }
  return found;
}
const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/** Whether a file still has the markers of a conflict. A doc may show some in a code fence, if it did so before. */
function hasMarkers(worktree, file, before) {
  const now = markersIn(textOf(path.join(worktree, file)));
  if (now.open || !now.fenced) return Boolean(now.open);
  return now.fenced > Math.max(...before.map((rev) => markersIn(gitText(worktree, ['cat-file', 'blob', `${rev}:${file}`])).fenced));
}

/** Files somebody committed with the markers of a conflict in them. */
export const committedMarkers = (worktree, files) => files.filter((file) => /\.(?:md|markdown|mmd|mermaid)$/i.test(file) && markersIn(textOf(path.join(worktree, file))).open > 1);

/**
 * The conflicts Git left no markers for (a picture, or a file one side deleted)
 * that nobody has touched since: [{ file, ours, theirs }], where the two say
 * which sides have the file. The folder holds what Git put there, which is no decision,
 * and neither is `git add`: for a staged file both sides come from HEAD and `head`.
 */
function undecidedConflicts(worktree, files, head) {
  if (!files.length) return [];
  const blob = (rev, file) => gitAnswer(worktree, ['rev-parse', '-q', '--verify', `${rev}:${file}`]) || undefined;
  const stages = new Map(files.map((file) => [file, {}]));
  for (const line of lines(worktree, ['ls-files', '-u', '-z'], 'could not list the conflicts')) {
    const [, oid, stage, file] = /^\d+ ([0-9a-f]+) (\d)\t([\s\S]*)$/.exec(line) || [];
    if (stages.has(file)) stages.get(file)[stage] = oid;
  }
  for (const [file, sides] of stages) if (!Object.keys(sides).length) Object.assign(sides, { 2: blob('HEAD', file), 3: blob(head, file) });
  return [...stages].filter(([file, { 2: ours, 3: theirs }]) => {
    if (!fs.existsSync(path.join(worktree, file))) return false; // deleted here: that is a decision
    const there = gitAnswer(worktree, ['hash-object', '--', file]);
    if (there !== (ours || theirs) || ours === theirs) return false;
    if (!ours || !theirs) return true;
    return gitAnswer(worktree, ['diff', '--no-ext-diff', '--numstat', ours, theirs])?.startsWith('-\t-') // Git takes it for binary
      || ['unset', 'binary'].includes(lines(worktree, ['check-attr', '-z', 'merge', '--', file], 'could not read the Git attributes')[2]);
  }).map(([file, { 2: ours, 3: theirs }]) => ({ file, ours: Boolean(ours), theirs: Boolean(theirs) }));
}

/**
 * A merge that is open in the worktree, or null:
 *   { origin, conflicts, marked, undecided }
 * `origin`: it takes in this session's branch from origin, so --apply finishes it.
 * `conflicts` has the unmerged files, and the undecided ones somebody staged.
 * `marked` are the files that still hold conflict markers, whether or not
 * somebody staged them; `undecided` comes from undecidedConflicts().
 */
export function openMerge(worktree, branch) {
  const head = commitOf(worktree, 'MERGE_HEAD');
  if (!head) return null;
  const unmerged = lines(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], 'could not list the conflicts');
  const start = gitAnswer(worktree, ['merge-base', 'HEAD', head]);
  const changed = (rev) => (start ? lines(worktree, ['diff', '--no-ext-diff', '--name-only', '--no-renames', '-z', start, rev, '--'], 'could not read the merge') : []);
  const theirs = new Set(changed(head));
  const both = [...new Set([...unmerged, ...changed('HEAD').filter((file) => theirs.has(file))])];
  const marked = both.filter((file) => hasMarkers(worktree, file, ['HEAD', head]));
  const undecided = undecidedConflicts(worktree, both.filter((file) => !marked.includes(file)), head);
  const conflicts = [...new Set([...unmerged, ...undecided.map(({ file }) => file)])];
  const from = `refs/remotes/origin/${branch}`;
  return { origin: hasCommit(worktree, from) && isAncestor(worktree, head, from), conflicts, marked, undecided };
}

/** Conflicted files without markers: resolved ones, and those that never had any. */
export const unmarked = (merge) => (merge?.conflicts || []).filter((file) => !merge.marked.includes(file));

const choice = ({ file, ours, theirs }, worktree, branch) => {
  if (ours && theirs) return `${shown(file)}: Git could not combine both versions, and the folder has this session's; for theirs run git -C ${shellQuote(worktree)} show ${shellQuote(`origin/${branch}:${file}`)} > ${shellQuote(path.join(worktree, file))}`;
  return ours ? `${shown(file)}: changed here and deleted on origin; delete it to accept that`
    : `${shown(file)}: deleted here and changed on origin, and the folder has their version; delete it to keep it deleted`;
};

export const mergeHelp = (merge, worktree, branch, command) => [
  ...(merge.marked.length ? [`edit ${some(merge.marked)} in ${worktree}: keep the text that is right and remove the lines with <<<<<<<, ======= and >>>>>>>`] : []),
  ...merge.undecided.slice(0, 5).map((conflict) => choice(conflict, worktree, branch)),
  ...(merge.undecided.length > 5 ? [`${merge.undecided.length - 5} more file(s) like these`] : []),
  `then run ${command} again: it finishes the merge and sends the docs`,
  ...(merge.undecided.length ? [`an agent asks the user which version is right before it does any of this; only when the user wants the files as they are in the folder now, add -y (${some(merge.undecided.map(({ file }) => file))})`] : []),
].join('; ');

/** Files that this session and the team branch changed in ways Git cannot combine. Needs Git 2.38; an older one finds none. */
export function teamConflicts(worktree, record) {
  const r = git(worktree, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', `refs/remotes/origin/${teamOf(record)}`]);
  return r.status === 1 ? [...new Set((r.stdout || '').split('\0').slice(1).filter(Boolean))] : [];
}

/** Merge origin/<branch> into the session, never the other way round and never by force. Returns the number of commits taken in. */
export function mergeOrigin(worktree, branch, command) {
  const from = `refs/remotes/origin/${branch}`;
  const count = commitsOf(worktree, [`HEAD..${from}`]).length;
  if (!count) return 0;
  // An ignored file is somebody's file too: Git would overwrite it without a word.
  const r = git(worktree, ['merge', '--ff', '--no-edit', '--no-overwrite-ignore', '-m', `Merge origin/${branch}`, from]);
  if (r.status === 0) return count;
  const merge = openMerge(worktree, branch);
  if (!merge?.conflicts.length) fail(`could not merge origin/${branch}: ${maskTextUrls((r.stderr || r.stdout || '').trim()).slice(-400)}; your docs are committed and nothing was pushed`);
  return fail(`origin/${branch} has ${count} commit(s) of somebody else that conflict with this session's docs. Your docs are committed, nothing was pushed, and the merge is open. Next: ${mergeHelp(merge, worktree, branch, command)}`);
}

/** Commit an open merge of origin/<branch> whose conflicts are resolved. */
export function concludeMerge(worktree, source) {
  for (const args of [['add', '-A', '--', source], ['commit', '-q', '--no-edit']]) {
    const r = git(worktree, args);
    if (r.status !== 0) fail(`could not finish the merge: ${maskTextUrls((r.stderr || r.stdout || '').trim()).slice(-400)}`);
  }
}

/** What Git and the host said when they did not take a push: no control characters, no credentials, and not without end. */
export function originSaid(stderr) {
  const said = String(stderr || '').replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)/g, '')
    .split(/[\r\n]+/).map((line) => line.replace(/[\0-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').trimEnd())
    .filter((line) => line.replace(/^remote:\s*/, '') && !line.startsWith('error: failed to push some refs'));
  const text = maskSecrets(redactString(maskTextUrls(said.slice(0, 40).join('\n')), Object.values(readSecrets())));
  return text.length > 3000 || said.length > 40 ? `${text.slice(0, 3000)}\n...` : text;
}

// ── what would be pushed ────────────────────────────────────────────────────

/** What is on origin already, as revision arguments: judging it again protects nothing. */
function sent(worktree, record, origin) {
  const known = [commitOf(worktree, `refs/remotes/origin/${teamOf(record)}`) || homeOf(record).baseCommit];
  if (origin.pushed) known.push(origin.tip, homeOf(record).sentHead);
  return known.filter((commit) => hasCommit(worktree, commit));
}

/**
 * Commits that would be pushed and touched a file that may not be sent, also
 * when a later commit removed it again: its contents would still be on origin.
 */
export function strayCommits(worktree, record, origin, source) {
  const known = sent(worktree, record, origin);
  const commits = commitsOf(worktree, ['--reverse', 'HEAD', ...known.map((commit) => `^${commit}`)]);
  const stray = [];
  for (const commit of commits) {
    // -c: of a merge, only the files that differ from both sides.
    const files = lines(worktree, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '--root', '-r', '-c', '-z', commit], `could not read commit ${commit.slice(0, 12)}`);
    const allowed = (file) => file.startsWith(`${source}/`) && (isContextFile(file) || path.posix.basename(file) === '.gitkeep'
      || known.some((base) => git(worktree, ['cat-file', '-e', `${base}:${file}`]).status === 0));
    const bad = files.filter((file) => !allowed(file));
    if (bad.length) stray.push({ commit, files: bad });
  }
  if (!stray.length) return [];
  // With a merge in between, a reset would turn everything the merge brought into changes of this session.
  const merges = commitsOf(worktree, ['--merges', 'HEAD', ...known.map((commit) => `^${commit}`)]);
  // Where the two parted, not the tip of origin: from there a teammate's newer files would look deleted.
  const from = origin.pushed && hasCommit(worktree, origin.tip) ? origin.tip : known[0];
  const start = from && gitAnswer(worktree, ['merge-base', 'HEAD', from]);
  return [...stray.slice(0, 5).map(({ commit, files }) => `commit ${commit.slice(0, 12)} touches ${some(files)}, which may not be sent; pushing it would publish that file even if a later commit removed it`),
    ...(stray.length > 5 ? [`${stray.length - 5} more commit(s) do the same`] : []),
    merges.length ? `no single step drops only those commits, because the session also holds a merge that is not on origin (${merges.slice(0, 3).map((commit) => commit.slice(0, 12)).join(', ')}): a person has to rebuild branch ${record.branch} without them`
      : start ? `to keep the docs and drop those commits, run yourself: git -C ${shellQuote(worktree)} reset --soft ${start.slice(0, 12)}; --apply then commits the docs again`
        : `where branch ${record.branch} started is unknown: a person has to rebuild it without them`];
}
