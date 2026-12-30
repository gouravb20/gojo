// gojo docs finish, and gojo finish for a docs session: commit the docs in the
// session's worktree of the workspace repository, then push the branch and open
// one pull request through the same plan, apply and cleanup as every other task.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shellQuote } from '../new-setup.mjs';
import { contextProblems } from '../context-check.mjs';
import { gitText, maskDeepUrls, maskTextUrls } from '../core/git.mjs';
import { contextSource } from '../docs-rules.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
import { loadDomain } from '../domain/load.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
import { removeTaskWorktree } from '../worktrees/paths.mjs';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { homeOf, isOpenSession, sessionDomain, sessionRefs, sessionWorktree, starterReadme } from './docs-session.mjs';
import { applyFinishPlan } from './finish-apply.mjs';
import { cleanupFinishedTask } from './finish-cleanup.mjs';
import { baseBranch, buildFinishPlan } from './finish-plan.mjs';
import { readTaskRecord, withTaskApplyLock, writeTaskRecord } from './record.mjs';

const git = (cwd, args) => spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const fields = (cwd, args, label) => {
  const r = git(cwd, args);
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.error?.message || '').trim()).slice(-400)}`);
  return (r.stdout || '').split('\0').filter(Boolean);
};
const shown = (file) => JSON.stringify(file).slice(1, -1);
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/**
 * What a session changed compared with the team branch it will be merged into:
 *   files    [{ status: A|M|D, path }], committed and uncommitted together
 *   pending  paths that are not committed yet
 *   problems why they cannot be sent
 * A README.md gojo wrote and nobody edited is a file like any other, unless
 * there is nothing else: then `starters` names them and there is nothing to send.
 */
function sessionChanges(domain, record, worktree) {
  const own = sessionDomain(domain, worktree);
  const source = contextSource(own);
  const inside = (file) => file.startsWith(`${source}/`);
  const status = fields(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 'could not read Git status')
    .map((line) => ({ code: line.slice(0, 2), path: line.slice(3) }));
  const home = homeOf(record);
  // Not the recorded base: after merging the team branch into the session, its files are not this session's.
  const base = gitText(worktree, ['merge-base', 'HEAD', `refs/remotes/origin/${baseBranch(home.baseRef)}`]) || home.baseCommit;
  const diff = fields(worktree, ['diff', '--no-ext-diff', '--name-status', '-z', '--no-renames', base, '--'], 'could not compare with the team branch');
  const files = [];
  for (let i = 0; i + 1 < diff.length; i += 2) files.push({ status: diff[i][0], path: diff[i + 1] });
  for (const { code, path: file } of status) if (code === '??') files.push({ status: 'A', path: file });
  files.sort((a, b) => (a.path < b.path ? -1 : 1));

  const problems = [];
  if (gitText(worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) problems.push('a merge is in progress; finish it with git commit (or stop it with git merge --abort) first');
  const outside = [...new Set([...files, ...status].map((f) => f.path).filter((file) => !inside(file)))];
  if (outside.length) {
    problems.push(`only files in ${source}/ can be sent, but these changed too: ${outside.slice(0, 5).map(shown).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''}; undo them in ${worktree}`);
  }
  const present = files.filter((f) => f.status !== 'D' && inside(f.path)).map((f) => f.path);
  for (const found of present.length ? contextProblems(worktree, own, { only: present }) : []) problems.push(`${shown(found.path)}: ${found.problem}`);

  const starters = new Map(record.docsRepos.map((r) => [`${r.docs}/README.md`, starterReadme(r.ref)]));
  const untouched = files.filter((f) => f.status === 'A' && starters.has(f.path) && read(path.join(worktree, f.path)) === starters.get(f.path)).map((f) => f.path);
  const onlyStarters = files.length === untouched.length && status.every((s) => s.code === '??');
  const groups = record.docsRepos.map((r) => ({ ref: r.ref, folder: r.docs, files: [] }));
  const others = { ref: null, folder: source, files: [] };
  for (const file of files.filter((f) => inside(f.path))) {
    const group = groups.find((g) => file.path.startsWith(`${g.folder}/`));
    (group || others).files.push({ status: file.status, path: group ? file.path.slice(group.folder.length + 1) : file.path });
  }
  const ignored = fields(worktree, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...record.docsRepos.map((r) => r.docs)], 'could not list ignored files');
  return { source, files, pending: onlyStarters ? [] : status.map((s) => s.path), starters: onlyStarters ? untouched : [], problems, groups: [...groups, others], ignored };
}

const NO_CHANGES = { source: null, files: [], pending: [], starters: [], problems: [], groups: [], ignored: [] };

/** The session's plan: the shared finish plan with the state of its files. */
function build(opts, ws, id) {
  const record = readTaskRecord(ws, id);
  const worktree = sessionWorktree(ws, record);
  const domain = loadDomain(ws);
  const live = fs.existsSync(path.join(worktree, '.git')) && isOpenSession(record);
  const changes = live ? sessionChanges(domain, record, worktree) : NO_CHANGES;
  const plan = buildFinishPlan({ ...opts, workspacePath: ws, positionals: [id] }, { docs: { pending: changes.pending.length, summary: changes.groups } });
  const [row] = plan.repositories;
  row.problems.push(...changes.problems);
  if (row.actions.some((action) => action.type === 'manual-pr')) {
    row.problems.push(`gojo opens pull requests on GitHub and Azure DevOps only; commit and push ${record.branch} in ${worktree} yourself, then open the pull request against ${baseBranch(row.baseRef)}`);
  }
  if (changes.ignored.length) row.warnings.push(`ignored by the workspace's .gitignore, so not sent: ${changes.ignored.slice(0, 5).map(shown).join(', ')}${changes.ignored.length > 5 ? ` and ${changes.ignored.length - 5} more` : ''}`);
  plan.problems = [...row.problems];
  plan.warnings = [...row.warnings];
  plan.ok = !plan.problems.length;
  if (!plan.ok && row.status !== 'cleaned') row.status = 'blocked';
  plan.docs = { repositories: changes.groups.filter((g) => g.ref || g.files.length), nothingToSend: live && nothingToSend(row) };
  return { record, worktree, domain, changes, plan, row };
}

/** No commit, no changed file and no pull request: the session holds nothing but what gojo put there. */
const nothingToSend = (row) => row.trusted && !row.toCommit && row.aheadBase === 0 && !row.unpushed && !row.pr && !row.problems.length;

const FILE_TEXT = { A: 'new', M: 'changed', D: 'removed', T: 'changed' };

function printPlan({ record, changes, plan, row }) {
  say(`docs session ${record.id} - dry run; nothing is committed, pushed or removed`);
  note(`repositories: ${sessionRefs(record).join(', ')}`);
  if (row.status === 'cleaned') { note('this session is finished and its worktree is removed'); return; }
  for (const group of plan.docs.repositories) {
    note(`${group.ref || 'other context files'}: ${group.files.length ? `${group.files.length} changed file(s) in ${group.folder}/` : 'no changes'}`);
    for (const file of group.files) note(`  ${FILE_TEXT[file.status] || file.status}  ${shown(file.path)}`);
  }
  note(`workspace repository: ${row.provider.kind === 'other' ? 'a Git host gojo cannot open pull requests on' : `${row.provider.kind} (${row.provider.repository})`}, pull request into ${baseBranch(row.baseRef)}`);
  if (row.pr) note(`pull request: ${row.pr.url || row.pr.id} (${row.pr.state})`);
  for (const problem of plan.problems) note(`BLOCKED: ${maskTextUrls(problem)}`);
  for (const warning of plan.warnings) note(`warning: ${maskTextUrls(warning)}`);
  const name = shellQuote(record.id);
  if (!plan.ok) note('fix what is blocked, then run this again');
  else if (plan.docs.nothingToSend) note(`nothing to send: no docs were written yet${changes.starters.length ? ' (only the README.md gojo created)' : ''}`);
  else if (row.status === 'merged') note(`the pull request is merged; remove the worktree with: gojo docs finish ${name} --cleanup`);
  else if (row.actions.some((a) => ['commit', 'push', 'create-pr'].includes(a.type))) note(`send it with: gojo docs finish ${name} --apply`);
  else note('everything is sent');
}

function commit({ record, worktree, changes }) {
  const { source } = changes;
  const step = (args, label) => { const r = git(worktree, args); if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.stdout || r.error?.message || '').trim()).slice(-600)}`); };
  step(['add', '-A', '--', source], 'could not stage the docs');
  // --only: a file someone staged elsewhere since the check above is not part of this commit.
  step(['commit', '-q', '-m', record.title || `Docs for ${sessionRefs(record).join(', ')}`, '--only', '--', source], 'could not commit the docs');
}

function apply(opts, ws, id) {
  const state = build(opts, ws, id);
  const { record, plan, row, changes } = state;
  if (row.status === 'cleaned') fail(`docs session ${id} is already finished`);
  if (!plan.ok) fail(`nothing was committed or sent:\n  - ${plan.problems.map(maskTextUrls).join('\n  - ')}`);
  if (plan.docs.nothingToSend) return { record, plan, sent: false };
  const committed = changes.pending.length;
  if (committed) commit(state);
  const next = committed ? build(opts, ws, id) : state;
  if (next.changes.pending.length) fail(`more files changed while the docs were being sent (${next.changes.pending.slice(0, 5).map(shown).join(', ')}); the others are committed, nothing was pushed; run this again`);
  return { record, plan: next.plan, sent: true, committed, applied: applyFinishPlan(next.plan, next.record, ws) };
}

function reportApplied(opts, { record, plan, sent, committed = 0, applied = null }) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(maskDeepUrls({ ...(applied || { schema: 1, applied: false, pushed: [], pullRequests: [], warnings: plan.warnings }), docs: plan.docs, committed: sent ? committed : 0 }), null, 2)}\n`);
    return;
  }
  if (!sent) { say(`docs session ${record.id} - nothing to send: no docs were written yet`); return; }
  say(`docs session ${record.id} - applied`);
  if (committed) note(`committed ${committed} file(s)`);
  if (applied.pushed.length) note(`pushed branch ${record.branch} of the workspace repository`);
  for (const pr of applied.pullRequests) note(`opened ${pr.provider} pull request ${pr.id}${pr.draft ? ' (draft)' : ''}: ${pr.url}`);
  const opened = new Set(applied.pullRequests.map((pr) => pr.id));
  for (const pr of applied.linkedPullRequests.filter((p) => !opened.has(p.id))) note(`updated pull request ${pr.id}: ${pr.url}`);
  for (const warning of [...plan.warnings, ...applied.warnings]) warn(maskTextUrls(warning));
  if (!committed && !applied.pushed.length && !applied.linkedPullRequests.length) note('everything was already sent');
  note(`after the merge: gojo docs finish ${shellQuote(record.id)} --cleanup`);
}

/** Remove the worktree of a session that never held any docs: there is no pull request to wait for. */
function dropEmpty(ws, { record, worktree, changes, row }) {
  for (const file of changes.starters) fs.rmSync(path.join(worktree, file));
  removeTaskWorktree(ws, worktree, { providerMerged: { head: row.head, branch: record.branch } });
  homeOf(record).cleanedAt = new Date().toISOString();
  Object.assign(record, { status: 'merged', updated: new Date().toISOString() });
  writeTaskRecord(ws, record);
  return { schema: 1, cleanup: true, removed: [WORKSPACE_REF], alreadyRemoved: [], kept: [], branchesDeleted: [WORKSPACE_REF], taskStatus: 'merged', notesKept: true };
}

function cleanup(opts, ws, id) {
  const state = build(opts, ws, id);
  if (state.plan.docs.nothingToSend) return { record: state.record, result: dropEmpty(ws, state) };
  return { record: state.record, result: cleanupFinishedTask(state.plan, state.record, ws, state.domain) };
}

function reportCleanup(opts, { record, result }) {
  if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(result), null, 2)}\n`);
  else {
    say(`docs session ${record.id} - cleanup`);
    for (const ref of result.removed) note(`removed its worktree${result.branchesDeleted.includes(ref) ? ' and its local branch' : ''}`);
    if (result.alreadyRemoved.length) note('already cleaned up');
    for (const item of result.kept) note(`kept ${item.repo === WORKSPACE_REF ? 'its worktree' : item.repo}: ${maskTextUrls(item.reason)}`);
    note(result.taskStatus === 'merged' ? 'the session is finished; notes are kept' : 'the session stays open; notes are kept');
  }
  if (result.kept.length) process.exitCode = 1;
}

/** Plan (default), --apply or --cleanup for docs session `id`. */
export function finishDocsSession(opts, ws, id) {
  if (opts.apply && opts.cleanup) fail('choose one of --apply (send the docs) or --cleanup (remove the worktree after the merge)');
  if (opts.draft && !opts.apply) fail('--draft needs --apply');
  if (!opts.apply && !opts.cleanup) {
    const state = build(opts, ws, id);
    if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(state.plan), null, 2)}\n`);
    else printPlan(state);
    if (!state.plan.ok) process.exitCode = 1;
    return;
  }
  // softly: fail() would end the process with the apply lock's cleanup skipped.
  const done = withTaskApplyLock(ws, id, () => softly(() => (opts.cleanup ? cleanup(opts, ws, id) : apply(opts, ws, id))));
  refreshArtifactsMap();
  if (opts.cleanup) reportCleanup(opts, done);
  else reportApplied(opts, done);
}
