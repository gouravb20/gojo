// A pure projection of one cross-repo task record onto its lifecycle. gojo
// status and gojo metrics both read it, so the two never disagree about where
// a task is. Nothing here touches the disk, Git or a provider: it only reads
// what `gojo start` and `gojo finish` already recorded on this machine. Every
// field is optional; old schema-1 records (no finish checkpoints, no activity
// counters, no timestamps) still project, with nulls where nothing is known.

/** Task states, in the order a task moves through them. */
export const TASK_LIFECYCLE = ['active', 'partially-published', 'in-review', 'partially-cleaned', 'merged'];

/** Repository states, in order. `merged` means a provider reported the merge. */
export const REPO_LIFECYCLE = ['active', 'published', 'in-review', 'merged', 'cleaned'];

const obj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

/** An ISO timestamp string when `value` parses as a date, else null. */
export function isoOrNull(value) {
  if (typeof value !== 'string' || !value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
const earliest = (values) => values.filter(Boolean).sort()[0] || null;
const latest = (values) => values.filter(Boolean).sort().at(-1) || null;

/** The provider's own word for a PR's state, normalized to open/merged/closed (or null). */
function prState(pr) {
  if (!pr) return null;
  const raw = String(pr.state || pr.status || '').toLowerCase();
  if (!raw) return null;
  return ({ active: 'open', completed: 'merged', abandoned: 'closed' })[raw] || raw;
}

/** One repository of a task record, projected. Pure: reads only `repo`. */
export function repoLifecycle(repo) {
  const r = obj(repo) || {};
  const finish = obj(r.finish) || {};
  const pr = obj(r.pr);
  const mergedPr = obj(r.mergedPr);
  const test = obj(finish.test) || obj(r.test);
  const state = prState(pr);
  const pushedAt = isoOrNull(finish.pushedAt) || isoOrNull(obj(r.push)?.pushedAt);
  const prCreatedAt = isoOrNull(finish.prCreatedAt) || isoOrNull(pr?.createdAt) || isoOrNull(pr?.creationDate) || isoOrNull(pr?.created_at);
  const cleanedAt = isoOrNull(r.cleanedAt);
  // Only a timestamp the provider itself reported counts as the merge time;
  // cleanedAt is when this machine noticed, which can be days later.
  const providerMergedAt = isoOrNull(finish.mergedAt) || isoOrNull(mergedPr?.mergedAt)
    || (state === 'merged' ? isoOrNull(pr?.mergedAt) || isoOrNull(pr?.merged_at) || isoOrNull(pr?.closedDate) : null);
  const merged = state === 'merged' || Boolean(providerMergedAt) || Boolean(mergedPr);
  const hasPr = Boolean(pr) || Boolean(prCreatedAt) || Boolean(mergedPr);
  let lifecycle = 'active';
  if (cleanedAt) lifecycle = 'cleaned';
  else if (merged) lifecycle = 'merged';
  else if (hasPr) lifecycle = 'in-review';
  else if (pushedAt) lifecycle = 'published';
  const id = pr ? (pr.number ?? pr.pullRequestId ?? pr.id ?? null) : (mergedPr?.id ?? null);
  return {
    ref: typeof r.ref === 'string' ? r.ref : null,
    lifecycle,
    published: Boolean(pushedAt) || hasPr,
    pr: hasPr ? {
      id, url: (typeof pr?.url === 'string' && pr.url) || (typeof mergedPr?.url === 'string' && mergedPr.url) || null,
      state: state || (merged ? 'merged' : null),
      draft: typeof finish.isDraft === 'boolean' ? finish.isDraft : (typeof pr?.isDraft === 'boolean' ? pr.isDraft : null),
    } : null,
    pushedAt, prCreatedAt,
    linkedAt: isoOrNull(finish.linkedAt) || isoOrNull(r.linkedAt),
    readyAt: isoOrNull(finish.readyAt) || isoOrNull(r.readyAt),
    mergedAt: providerMergedAt, cleanedAt,
    tests: test && typeof test.status === 'string' ? test.status : null,
  };
}

/** Apply/PR activity counters, normalized; a counter that was never written stays null. */
function activityOf(record) {
  const a = obj(record.activity) || {};
  return {
    applyAttempts: count(a.applyAttempts),
    applyFailures: count(a.applyFailures),
    firstApplyAt: isoOrNull(a.firstApplyAt),
    lastApplyAt: isoOrNull(a.lastApplyAt),
    prCreateAttempts: count(a.prCreateAttempts),
    prCreateSuccesses: count(a.prCreateSuccesses),
    prCreateFailures: count(a.prCreateFailures),
    // Older records called this counter resumes; it has always included ordinary review fixes.
    repeatApplies: count(a.repeatApplies ?? a.resumes),
  };
}

/**
 * A whole task, projected. `state` is one of TASK_LIFECYCLE:
 *   merged               every repository cleaned up, or the record says merged
 *   partially-cleaned    some repositories cleaned up, others not yet
 *   in-review            every repository has a PR (open or merged), none cleaned
 *   partially-published  something was pushed or a PR exists, but not for every repository
 *   active               nothing published yet
 */
export function taskLifecycle(record) {
  const rec = obj(record) || {};
  const repos = (Array.isArray(rec.repos) ? rec.repos : []).map(repoLifecycle);
  const total = repos.length;
  const n = (pred) => repos.filter(pred).length;
  const counts = {
    total,
    published: n((r) => r.published),
    withPr: n((r) => Boolean(r.pr)),
    merged: n((r) => r.lifecycle === 'merged' || r.lifecycle === 'cleaned'),
    cleaned: n((r) => r.lifecycle === 'cleaned'),
  };
  let state = 'active';
  if (rec.status === 'merged' || (total > 0 && counts.cleaned === total)) state = 'merged';
  else if (counts.cleaned > 0) state = 'partially-cleaned';
  else if (total > 0 && counts.withPr === total) state = 'in-review';
  else if (counts.published > 0) state = 'partially-published';
  const allMerged = total > 0 && repos.every((r) => r.mergedAt);
  const allCleaned = total > 0 && counts.cleaned === total;
  return {
    state,
    created: isoOrNull(rec.created),
    updated: isoOrNull(rec.updated),
    crossRepo: total > 1,
    counts,
    firstPushAt: earliest(repos.map((r) => r.pushedAt)),
    firstPrAt: earliest(repos.map((r) => r.prCreatedAt)),
    // The task merged when its last repository merged, as the providers report it.
    mergedAt: allMerged ? latest(repos.map((r) => r.mergedAt)) : null,
    cleanedAt: allCleaned ? latest(repos.map((r) => r.cleanedAt)) : null,
    activity: activityOf(rec),
    repos,
  };
}

/** Milliseconds from `from` to `to` (ISO strings), or null when either is missing or the order is impossible. */
export function elapsedMs(from, to) {
  if (!from || !to) return null;
  const d = Date.parse(to) - Date.parse(from);
  return Number.isFinite(d) && d >= 0 ? d : null;
}
