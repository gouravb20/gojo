// Cleanup phase for gojo finish: after a repository's PR is merged, remove its
// clean, fully pushed task worktree and mark the task finished once every
// repository is done. Notes are kept; remote branches, main clones and
// unmerged work are never touched.
import { removeTaskWorktree, worktreeSource } from '../worktrees/paths.mjs';
import { maskTextUrls } from '../core/git.mjs';
import { writeTaskRecord } from './record.mjs';
import { fail } from '../cli/output.mjs';

const clean = (value) => maskTextUrls(String(value || '').trim()).slice(-400);

function whyKept(row) {
  if (row.status === 'cleaned') return null;
  if (!row.exists) return 'worktree is missing; its PR state cannot be checked';
  if (!row.trusted) return 'the directory is not this task’s recorded worktree';
  if (row.dirty) return 'uncommitted changes';
  if (row.prStatus === 'unknown' || row.prStatus === 'unavailable') return `PR state is unknown (${row.warnings.at(-1) || 'query failed'})`;
  if (row.status !== 'merged') return row.pullRequests.some((pr) => pr.state === 'open') ? 'its PR is still open' : 'no merged PR covers the current commits';
  return null;
}

/** Remove the worktrees of merged repositories. `record` carries the cleaned markers. */
export function cleanupFinishedTask(plan, record, ws, domain, { remove = removeTaskWorktree } = {}) {
  const removed = [];
  const kept = [];
  const branches = [];
  const already = [];
  for (const row of plan.repositories) {
    if (row.status === 'cleaned') { already.push(row.ref); continue; }
    const reason = whyKept(row);
    if (reason) { kept.push({ repo: row.ref, reason }); continue; }
    const [group, repo] = row.ref.split('/');
    try {
      const result = remove(worktreeSource(ws, domain, group, repo), row.path);
      removed.push(row.ref);
      if (result.branchDeleted) branches.push(row.ref);
      const saved = record.repos.find((item) => item.ref === row.ref);
      if (saved) saved.cleanedAt = new Date().toISOString();
    } catch (e) {
      kept.push({ repo: row.ref, reason: clean(e.message) });
    }
  }
  const done = record.repos.every((item) => item.cleanedAt);
  if (removed.length) {
    record.updated = new Date().toISOString();
    if (done) record.status = 'merged';
    writeTaskRecord(ws, record);
  } else if (done && record.status !== 'merged' && record.repos.length) {
    record.status = 'merged';
    record.updated = new Date().toISOString();
    writeTaskRecord(ws, record);
  }
  if (!removed.length && !already.length && !kept.length) fail(`task ${record.id}: nothing to clean up`);
  return { schema: 1, cleanup: true, removed, alreadyRemoved: already, kept, branchesDeleted: branches, taskStatus: record.status, notesKept: true };
}
