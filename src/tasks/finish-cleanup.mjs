// Cleanup phase for gojo finish: after a repository's PR is merged, remove its
// clean, published (pushed, or covered by an exact merged-PR attestation)
// task worktree and mark the task finished once every
// repository is done. Notes are kept; remote branches, main clones and
// unmerged work are never touched.
//
// Squash/rebase merges leave the original commits on no remote once the
// provider deletes the source branch, so "every commit is on a remote" and
// "the branch is an ancestor of the base" are both false for genuinely merged
// work. For that one case the plan supplies a mergedPr attestation: the
// selected PR is merged at exactly the worktree's current HEAD. The attestation
// is passed through verbatim; removeTaskWorktree decides what it waives, and
// without a complete, matching attestation nothing about removal changes.
import { removeTaskWorktree, worktreeSource } from '../worktrees/paths.mjs';
import { gitText, maskTextUrls } from '../core/git.mjs';
import { writeTaskRecord } from './record.mjs';
import { fail, softly } from '../cli/output.mjs';

const clean = (value) => maskTextUrls(String(value || '').trim()).slice(-400);
const comparable = (record) => {
  const { updated, ...rest } = record;
  return JSON.stringify(rest);
};

/**
 * A provider observation, not a removal attestation. Record it only when the
 * selected merged PR covers the current HEAD, including a dirty worktree;
 * an older PR's merge never marks newer local work merged. Attestation stays strict.
 */
function mergedObservation(row) {
  const selected = row.pr || row.selectedPr || null;
  if (!selected || selected.state !== 'merged' || !row.head) return null;
  // Some providers omit headOid; the planner then calls it merged only with
  // zero commits ahead of base. A known, different head is never an observation
  // of this repository's current work.
  if (selected.headRefOid ? selected.headRefOid !== row.head : row.status !== 'merged') return null;
  return {
    provider: selected.provider ?? row.provider?.kind ?? null,
    id: selected.id ?? null, url: selected.url ?? null,
    head: selected.headRefOid || row.head, branch: row.branch ?? null,
    mergedAt: selected.mergedAt ?? null,
  };
}

/**
 * The merged-PR proof for exactly this HEAD and branch, or null when every
 * guard stays. Only the planner's single newest selected PR may attest: an
 * older merged PR never covers a branch whose newest PR is open or closed.
 */
export function providerAttestation(row) {
  if (row.status !== 'merged' || !row.trusted || row.dirty || !row.head) return null;
  const selected = row.pr || row.selectedPr || null;
  if (!selected || selected.state !== 'merged' || selected.headRefOid !== row.head) return null;
  const merged = row.mergedPr;
  if (!merged || merged.head !== row.head || merged.id !== selected.id) return null;
  if (!merged.provider || selected.id === null || selected.id === undefined || !selected.url) return null;
  return {
    provider: row.provider?.kind ?? null, id: selected.id, url: selected.url,
    head: row.head, branch: row.branch, mergedAt: selected.mergedAt ?? null,
  };
}

export function whyKept(row, attested) {
  if (row.status === 'cleaned') return null;
  if (!row.exists) return 'worktree is missing; its PR state cannot be checked';
  if (row.unreadable) return `${row.unreadable}; nothing was removed`;
  if (!row.trusted) return 'the directory is not this task’s recorded worktree';
  if (row.dirty) return 'uncommitted changes';
  if (row.unpushed === null || row.unpushed === undefined) return 'could not count the commits missing from origin; nothing was removed';
  if (row.prStatus === 'unknown' || row.prStatus === 'unavailable') return `PR state is unknown (${row.warnings.at(-1) || 'query failed'})`;
  if (row.status !== 'merged') return row.pullRequests.some((pr) => pr.state === 'open') ? 'its PR is still open' : 'no merged PR covers the current commits';
  // The selected merged PR must be for exactly this HEAD, and any attestation
  // must describe that same PR; otherwise nothing is removed, attested or not.
  const selected = row.pr || row.selectedPr || null;
  if (selected?.headRefOid && selected.headRefOid !== row.head) {
    return `the merged PR ${selected.id} is for another commit; no merged pull request covers this exact HEAD`;
  }
  if (row.mergedPr && (row.mergedPr.head !== row.head || (selected && row.mergedPr.id !== selected.id))) {
    return 'the merged-PR attestation does not match the selected PR; no merged pull request covers this exact HEAD';
  }
  // A merged PR at an older tip does not publish the commits on top of it, and
  // an unattested squash merge cannot prove them either. Say so here instead of
  // letting the lower-level "pass --force" refusal misdirect the user.
  // The plan's count is relative to the base once origin/<branch> is gone, so
  // ask Git for the exact number of commits on no remote: a merge-commit merge
  // whose source branch was deleted has none and is still removable.
  if (row.unpushed > 0 && !attested) {
    const text = gitText(row.path, ['rev-list', '--count', 'HEAD', '--not', '--remotes']);
    if (text === null || !/^\d+$/.test(text)) return 'could not count the commits missing from origin; nothing was removed';
    if (Number(text)) return `${text} local commit(s) are on no remote and no merged pull request covers this exact HEAD; push them, or re-run once the provider shows this HEAD merged`;
  }
  return null;
}

/** Remove the worktrees of merged repositories. `record` carries the cleaned markers. */
export function cleanupFinishedTask(plan, record, ws, domain, { remove = removeTaskWorktree } = {}) {
  const removed = [];
  const kept = [];
  const branches = [];
  const providerMergedBranches = [];
  const already = [];
  let baseline = comparable(record);
  const checkpoint = () => {
    if (comparable(record) === baseline) return false;
    record.updated = new Date().toISOString();
    writeTaskRecord(ws, record);
    baseline = comparable(record);
    return true;
  };
  for (const row of plan.repositories) {
    if (row.status === 'cleaned') { already.push(row.ref); continue; }
    const observation = mergedObservation(row);
    if (observation) {
      const saved = record.repos.find((item) => item.ref === row.ref);
      if (saved) {
        saved.mergedPr = observation;
        if (saved.finish === undefined || saved.finish === null) saved.finish = {};
        if (typeof saved.finish === 'object' && !Array.isArray(saved.finish)) saved.finish.mergedAt = observation.mergedAt;
        // A malformed foreign finish value is left alone; mergedPr carries mergedAt.
      }
      // Persist before any keep/remove decision. Identical observations do not
      // rewrite the record merely to refresh its timestamp.
      checkpoint();
    }
    const providerMerged = providerAttestation(row);
    const reason = whyKept(row, Boolean(providerMerged));
    if (reason) { kept.push({ repo: row.ref, reason }); continue; }
    const [group, repo] = row.ref.split('/');
    try {
      // fail() exits the process unless soft errors are on: one refusal must be
      // reported as kept, not end the whole cleanup run.
      const result = softly(() => remove(worktreeSource(ws, domain, group, repo), row.path, providerMerged ? { providerMerged } : {}));
      removed.push(row.ref);
      if (result.branchDeleted) branches.push(row.ref);
      if (result.branchDeleteMode === 'provider-merged' || result.branchForceDeleted === true) providerMergedBranches.push(row.ref);
      const saved = record.repos.find((item) => item.ref === row.ref);
      if (saved) {
        saved.cleanedAt = new Date().toISOString();
        const pr = row.pr || row.selectedPr || null;
        saved.mergedPr = observation || {
          provider: row.provider?.kind ?? null, id: pr?.id ?? providerMerged?.id ?? null,
          url: pr?.url ?? providerMerged?.url ?? null, head: row.head, mergedAt: pr?.mergedAt ?? null,
        };
      }
      // Checkpoint each removal: a later failure must not forget this one.
      if (record.repos.every((item) => item.cleanedAt)) record.status = 'merged';
      checkpoint();
    } catch (e) {
      kept.push({ repo: row.ref, reason: clean(e.message) });
    }
  }
  const done = record.repos.every((item) => item.cleanedAt);
  if (!removed.length && done && record.status !== 'merged' && record.repos.length) {
    record.status = 'merged';
    checkpoint();
  }
  if (!removed.length && !already.length && !kept.length) fail(`task ${record.id}: nothing to clean up`);
  return {
    schema: 1, cleanup: true, removed, alreadyRemoved: already, kept, branchesDeleted: branches,
    providerMergedBranches, taskStatus: record.status, notesKept: true,
  };
}
