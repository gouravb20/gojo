// The branch of a docs session, here and on origin: whether it is really this
// session's, what a teammate added to it, and which commits would be sent.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shellQuote } from '../agent.mjs';
import { fail } from '../cli/output.mjs';
import { gitText, maskTextUrls } from '../core/git.mjs';
import { isContextFile } from '../docs-rules.mjs';
import { adoptDocsWorktree, originBranches, refreshBranches } from '../worktrees/workspace-repository.mjs';
import { homeOf, sessionWorktree } from './docs-session.mjs';
import { baseBranch } from './finish-plan.mjs';
import { writeTaskRecord } from './record.mjs';

// submodule.recurse off: the main clones are submodules of the workspace, and nothing here may reach into them.
const git = (cwd, args) => spawnSync('git', ['-C', cwd, '-c', 'submodule.recurse=false', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const lines = (cwd, args, label) => {
  const r = git(cwd, ['--no-optional-locks', ...args]);
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.error?.message || '').trim()).slice(-400)}`);
  return (r.stdout || '').split('\0').filter(Boolean);
};
const isAncestor = (cwd, older, newer) => git(cwd, ['merge-base', '--is-ancestor', older, newer]).status === 0;
const hasCommit = (cwd, commit) => Boolean(commit) && git(cwd, ['cat-file', '-e', `${commit}^{commit}`]).status === 0;
const shown = (file) => JSON.stringify(file).slice(1, -1);
const some = (list, max = 5) => `${list.slice(0, max).map(shown).join(', ')}${list.length > max ? ` and ${list.length - max} more` : ''}`;

export const teamOf = (record) => baseBranch(homeOf(record).baseRef);
/** What the record knows of this session's own pushes. */
export const recordedPush = (home) => Boolean(home.finish?.pushedAt || home.pr || home.sentHead);

/** Whether this session's branch and `tip` share a commit the team branch does not have: then they are one branch. */
function sharesWork(ws, record, tip) {
  const common = gitText(ws, ['merge-base', `refs/heads/${record.branch}`, tip]);
  const team = gitText(ws, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${teamOf(record)}`]) || homeOf(record).baseCommit;
  return Boolean(common) && !isAncestor(ws, common, team);
}

/**
 * Ask origin about the team branch and the session's branch:
 *   { state: 'present' | 'absent' | 'unknown', reason, tip, pushed, foreign, next }
 * `pushed`: this session sent its branch before. `foreign`: origin has a branch
 * of that name that somebody else pushed; `next` is the free name --apply takes.
 */
export function lookAtOrigin(ws, record) {
  const home = homeOf(record);
  if (home.cleanedAt) return { state: 'absent', reason: null, tip: null, pushed: true, foreign: false, next: null }; // finished: nothing to ask
  const found = refreshBranches(ws, [teamOf(record), record.branch]);
  if (found.problem) return { state: 'unknown', reason: found.problem, tip: null, pushed: recordedPush(home), foreign: false, next: null };
  const tip = found.tips.get(record.branch) || null;
  const pushed = recordedPush(home) || Boolean(tip && sharesWork(ws, record, tip));
  const foreign = Boolean(tip) && !pushed;
  return { state: tip ? 'present' : 'absent', reason: null, tip, pushed, foreign, next: foreign ? nextBranch(ws, record.branch) : null };
}

/** branch-2, branch-3, ...: the first that neither this clone nor origin has. */
function nextBranch(ws, branch) {
  const { names, problem } = originBranches(ws, branch);
  if (problem) fail(`could not look for a free branch name on origin: ${problem}`);
  for (let n = 2; n < 1000; n++) {
    const name = `${branch}-${n}`;
    const here = gitText(ws, ['for-each-ref', '--count=1', '--format=%(refname)', `refs/heads/${name}`]);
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

/** A rename that was cut off before the record was written: the recorded branch is gone and the worktree is on the new one. */
export function settleRename(ws, record) {
  const there = gitText(sessionWorktree(ws, record), ['branch', '--show-current']);
  if (!there || there === record.branch || gitText(ws, ['rev-parse', '--verify', '-q', `refs/heads/${record.branch}`])) return;
  followBranch(ws, record, there);
}

// ── what a teammate added ───────────────────────────────────────────────────

const MARKERS = /^(?:<{7}|>{7})(?: |$)/m;

/**
 * A merge that is open in the worktree, or null:
 *   { origin, conflicts, marked }
 * `origin`: it takes in this session's branch from origin, so --apply finishes it.
 * `marked` are the conflicted files that still hold conflict markers.
 */
export function openMerge(worktree, branch) {
  const head = gitText(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
  if (!head) return null;
  const conflicts = [...new Set(lines(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], 'could not list the conflicts'))];
  const marked = conflicts.filter((file) => { try { return MARKERS.test(fs.readFileSync(path.join(worktree, file), 'utf8')); } catch { return false; } });
  return { origin: isAncestor(worktree, head, `refs/remotes/origin/${branch}`), conflicts, marked };
}

/** Conflicts Git left no markers for: a picture, or a file one side deleted. Nothing in them shows whether somebody decided. */
export const unmarked = (merge) => (merge?.conflicts || []).filter((file) => !merge.marked.includes(file));

export const mergeHelp = (merge, worktree, command) => {
  const plain = unmarked(merge);
  return [
    ...(merge.marked.length ? [`edit ${some(merge.marked)} in ${worktree}: keep the text that is right and remove the lines with <<<<<<<, ======= and >>>>>>>`] : []),
    ...(plain.length ? [`${some(plain)}: Git could not combine both versions; put the file there as it should be, or delete it`] : []),
    `then run ${command} again: it finishes the merge and sends the docs`,
  ].join('; ');
};

/** Merge origin/<branch> into the session, never the other way round and never by force. Returns the number of commits taken in. */
export function mergeOrigin(worktree, branch, command) {
  const from = `refs/remotes/origin/${branch}`;
  const count = Number(gitText(worktree, ['rev-list', '--count', `HEAD..${from}`]) || 0);
  if (!count) return 0;
  // An ignored file is somebody's file too: Git would overwrite it without a word.
  const r = git(worktree, ['merge', '--ff', '--no-edit', '--no-overwrite-ignore', '-m', `Merge origin/${branch}`, from]);
  if (r.status === 0) return count;
  const merge = openMerge(worktree, branch);
  if (!merge?.conflicts.length) fail(`could not merge origin/${branch}: ${maskTextUrls((r.stderr || r.stdout || '').trim()).slice(-400)}; your docs are committed and nothing was pushed`);
  return fail(`origin/${branch} has ${count} commit(s) of somebody else that conflict with this session's docs. Your docs are committed, nothing was pushed, and the merge is open. Next: ${mergeHelp(merge, worktree, command)}`);
}

/** Commit an open merge of origin/<branch> whose conflicts are resolved. */
export function concludeMerge(worktree, source) {
  for (const args of [['add', '-A', '--', source], ['commit', '-q', '--no-edit']]) {
    const r = git(worktree, args);
    if (r.status !== 0) fail(`could not finish the merge: ${maskTextUrls((r.stderr || r.stdout || '').trim()).slice(-400)}`);
  }
}

// ── what would be pushed ────────────────────────────────────────────────────

/** What is on origin already, as revision arguments: judging it again protects nothing. */
function sent(worktree, record, origin) {
  const known = [gitText(worktree, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${teamOf(record)}`]) || homeOf(record).baseCommit];
  if (origin.pushed) known.push(origin.tip, homeOf(record).sentHead);
  return known.filter((commit) => hasCommit(worktree, commit));
}

/**
 * Commits that would be pushed and touched a file that may not be sent, also
 * when a later commit removed it again: its contents would still be on origin.
 */
export function strayCommits(worktree, record, origin, source) {
  const known = sent(worktree, record, origin);
  const commits = (gitText(worktree, ['rev-list', '--reverse', 'HEAD', ...known.map((commit) => `^${commit}`), '--']) || '').split('\n').filter(Boolean);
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
  // Where the two parted, not the tip of origin: from there a teammate's newer files would look deleted.
  const start = gitText(worktree, ['merge-base', 'HEAD', origin.pushed && hasCommit(worktree, origin.tip) ? origin.tip : known[0]]);
  return [...stray.slice(0, 5).map(({ commit, files }) => `commit ${commit.slice(0, 12)} touches ${some(files)}, which may not be sent; pushing it would publish that file even if a later commit removed it`),
    ...(stray.length > 5 ? [`${stray.length - 5} more commit(s) do the same`] : []),
    `to keep the docs and drop those commits, run yourself: git -C ${shellQuote(worktree)} reset --soft ${start?.slice(0, 12)}; --apply then commits the docs again`];
}
