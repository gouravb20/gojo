// gojo finish for a local docs task (gojo start --docs --local): put the task's gojo-docs/
// changes on each main clone's local `gojo` branch as one commit. Nothing is
// pushed and no pull request is opened.
import fs from 'node:fs';
import path from 'node:path';
import { commitDocs, commitOf, DOCS_DIR, docsProblem, docsTree, GOJO_BRANCH, gojoCheckout, isAncestor, sameOutsideDocs } from '../gojo-branch.mjs';
import { acquireFollowLock } from '../repo-follow.mjs';
import { gitText } from '../core/git.mjs';
import { fail, note, say, softly } from '../cli/output.mjs';
import { loadDomain } from '../domain/load.mjs';
import { worktreeIdentity } from '../worktrees/identity.mjs';
import { removeTaskWorktree, worktreeSource } from '../worktrees/paths.mjs';
import { readTaskRecord, taskSlug, withTaskApplyLock, writeTaskRecord } from './record.mjs';

const STATUS = ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--no-renames'];

function inspect(ws, domain, record, saved) {
  const [group, repo] = saved.ref.split('/');
  const row = { ref: saved.ref, path: path.resolve(ws, String(saved.path)), status: 'blocked', head: null, files: [], problem: null };
  const blocked = (problem) => ({ ...row, problem });
  if (saved.cleanedAt && !fs.existsSync(row.path)) return { ...row, status: 'cleaned' };
  if (!fs.existsSync(path.join(row.path, '.git'))) return blocked('its worktree is missing');
  const identity = worktreeIdentity(ws, domain, row.path);
  if (identity?.kind !== 'worktree' || `${identity.group}/${identity.repo}` !== saved.ref || identity.taskId !== record.id) return blocked('the recorded path is not this task’s worktree');
  if (identity.branch !== record.branch) return blocked(`expected branch ${record.branch}, found ${identity.branch || '(detached HEAD)'}`);
  const dirty = gitText(row.path, STATUS);
  if (dirty === null) return blocked('could not read Git status');
  if (dirty) return blocked('uncommitted changes');
  row.head = commitOf(row.path, 'HEAD');
  row.source = worktreeSource(ws, domain, group, repo);
  const state = gojoCheckout(row.source);
  if (!state) return blocked(`the main clone is not on its ${GOJO_BRANCH} branch (gojo repo branch ${saved.ref} --apply)`);
  if (state.problem) return blocked(state.problem);
  row.state = state;
  const onGojo = Boolean(saved.docsCommit) && isAncestor(row.source, saved.docsCommit, state.head);
  const from = gitText(row.path, ['merge-base', row.head, state.head]);
  if (!from) return blocked(`the task shares no history with ${GOJO_BRANCH}`);
  if (!sameOutsideDocs(row.path, row.head, from)) return blocked(`the task changes files outside ${DOCS_DIR}/; a local docs task cannot ship them`);
  const mine = docsTree(row.path, row.head);
  if ((onGojo && saved.docsHead === row.head) || mine === docsTree(row.path, state.head)) return { ...row, status: 'landed' };
  // What this task already put on gojo is its own starting point for the next round.
  const since = onGojo && saved.docsHead && isAncestor(row.path, saved.docsHead, row.head)
    && docsTree(row.path, saved.docsHead) === docsTree(row.path, state.head) ? saved.docsHead : from;
  const before = docsTree(row.path, since);
  if (mine === before) return { ...row, status: 'nothing-to-ship' };
  const shape = docsProblem(row.path, row.head, { sizes: true });
  if (shape) return blocked(shape);
  if (before !== docsTree(row.path, state.head)) return blocked(`${DOCS_DIR}/ changed on ${GOJO_BRANCH} since this task started; run git merge heads/${GOJO_BRANCH} in the worktree and finish again`);
  if (gitText(row.source, STATUS)) return blocked('the main clone has uncommitted changes');
  row.files = (gitText(row.path, ['diff', '--name-status', '--no-renames', since, row.head, '--', DOCS_DIR]) || '').split('\n').filter(Boolean);
  return { ...row, status: 'ready' };
}

const publicRow = ({ ref, path: at, status, head, files, problem, commit }) => ({ ref, path: at, status, head, files, problem, ...(commit ? { commit } : {}) });

export function finishDocsTask(opts, ws, id) {
  if (opts.draft) fail('--draft does not apply to a local docs task: it opens no pull request');
  if (!opts.apply && !opts.cleanup) return report(opts, build(ws, id), 'dry run; nothing is changed');
  return withTaskApplyLock(ws, id, () => {
    const release = acquireFollowLock(ws);
    if (!release) fail('another gojo update is running; try again in a minute');
    // softly: fail() exits the process, which would leave the lock behind.
    try { return softly(() => (opts.cleanup ? cleanup(opts, ws, id) : apply(opts, ws, id))); }
    finally { release(); }
  });
}

function build(ws, id) {
  const record = readTaskRecord(ws, id);
  const domain = loadDomain(ws);
  return { record, rows: record.repos.map((saved) => inspect(ws, domain, record, saved)) };
}

function apply(opts, ws, id) {
  const { record, rows } = build(ws, id);
  const problems = rows.filter((row) => row.problem);
  if (problems.length) fail(`nothing was changed:\n  - ${problems.map((row) => `${row.ref}: ${row.problem}`).join('\n  - ')}`);
  for (const row of rows.filter((r) => r.status === 'ready')) {
    row.commit = commitDocs(row.source, row.state, row.head, taskSlug(record.id));
    row.status = 'landed';
    const saved = record.repos.find((item) => item.ref === row.ref);
    saved.docsHead = row.head;
    saved.docsCommit = row.commit;
    record.updated = new Date().toISOString();
    writeTaskRecord(ws, record);
  }
  return report(opts, { record, rows }, 'applied to this machine only; nothing was pushed');
}

function cleanup(opts, ws, id) {
  const { record, rows } = build(ws, id);
  for (const row of rows) {
    if (!['landed', 'nothing-to-ship'].includes(row.status)) continue;
    try {
      softly(() => removeTaskWorktree(row.source, row.path, { providerMerged: { head: row.head, branch: record.branch } }));
      row.status = 'cleaned';
      record.repos.find((item) => item.ref === row.ref).cleanedAt = new Date().toISOString();
      if (record.repos.every((item) => item.cleanedAt)) record.status = 'merged';
      record.updated = new Date().toISOString();
      writeTaskRecord(ws, record);
    } catch (e) { row.problem = e.message; }
  }
  for (const row of rows) if (row.status !== 'cleaned') row.problem ||= 'its docs are not on the gojo branch yet';
  return report(opts, { record, rows }, 'cleanup');
}

function report(opts, { record, rows }, headline) {
  const ok = rows.every((row) => !row.problem);
  if (opts.json) process.stdout.write(`${JSON.stringify({ schema: 1, docs: true, task: { id: record.id, branch: record.branch }, ok, repositories: rows.map(publicRow) }, null, 2)}\n`);
  else {
    say(`local docs task ${record.id} - ${headline}`);
    for (const row of rows) {
      note(`${row.ref}: ${row.status}${row.commit ? ` as ${row.commit.slice(0, 12)}` : ''}${row.problem ? ` - ${row.problem}` : ''}`);
      for (const file of row.files) note(`  ${JSON.stringify(file.replace('\t', ' ')).slice(1, -1)}`);
    }
  }
  if (!ok) process.exitCode = 1;
}
