// Aggregate pilot metrics over this machine's task records and guard-block
// counter. Pure: the caller reads the records and the counter; nothing here
// touches the disk, Git, a provider or the network, and nothing is sent
// anywhere. The output carries counts, rates and durations only - never a
// task id, title, username, URL, branch or repository name.
import { elapsedMs, taskLifecycle } from './lifecycle.mjs';

export const METRICS_SCHEMA = 1;

const SINCE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC midnight a --since YYYY-MM-DD names, as an ISO string; throws on anything else. */
export function parseSince(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = SINCE_RE.exec(String(value));
  const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!m || !Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== value) {
    throw new Error(`--since needs a calendar date as YYYY-MM-DD, not '${value}'`);
  }
  return new Date(t).toISOString();
}

const ratio = (part, whole) => (whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null);
const hours = (ms) => Math.round((ms / 3600000) * 100) / 100;

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** A timing summary with explicit coverage: how many tasks had both ends, how many did not. */
function timing(durations, population) {
  const known = durations.filter((d) => d !== null);
  const m = median(known);
  return { medianHours: m === null ? null : hours(m), count: known.length, missing: population - known.length };
}

const sum = (values) => values.reduce((a, b) => a + b, 0);

/** The guard categories gojo's PreToolUse hook records; anything else is counted as `other`. */
export const GUARD_CATEGORIES = ['main-clone-write', 'main-clone-git', 'main-clone-remove', 'credentials', 'env-export', 'destructive', 'guard-failure', 'other'];

/**
 * Metrics for `records` (validated task records) and `guardBlocks`
 * ([{ at, tool, category }]). `since` (ISO) keeps tasks created on or after it
 * and guard blocks at or after it; a record with no usable created/updated
 * time cannot be placed in a period and is excluded (and counted) when
 * `since` is set.
 */
export function computeMetrics({ records = [], guardBlocks = [], invalidRecords = 0, since = null, now = () => new Date() } = {}) {
  const all = records.map((record) => taskLifecycle(record));
  let undated = 0;
  const tasks = all.filter((t) => {
    if (!since) return true;
    const when = t.created || t.updated;
    if (!when) { undated += 1; return false; }
    return when >= since;
  });
  const states = Object.fromEntries(['active', 'partially-published', 'in-review', 'partially-cleaned', 'merged'].map((s) => [s, 0]));
  for (const t of tasks) states[t.state] += 1;
  const repos = tasks.flatMap((t) => t.repos);

  const applied = tasks.filter((t) => t.activity.applyAttempts !== null);
  const attempts = sum(applied.map((t) => t.activity.applyAttempts));
  const failures = sum(applied.map((t) => t.activity.applyFailures ?? 0));
  // Repeated applies are mutating applies after a task's first: retries and
  // ordinary review fixes both count, and no interrupted-run recovery is implied.
  // Failures count only the mutation phase (a failed test never reaches it), so
  // no test-failure rate exists here.
  const tasksRepeated = applied.filter((t) => (t.activity.repeatApplies ?? 0) > 0).length;

  // PR creation attempts exist only where finish recorded the counter; the
  // created count is the PRs the records hold, which every record can show.
  const prCounted = tasks.filter((t) => t.activity.prCreateAttempts !== null);
  const prAttempts = sum(prCounted.map((t) => t.activity.prCreateAttempts));
  const prSuccesses = sum(prCounted.map((t) => t.activity.prCreateSuccesses ?? t.counts.withPr));

  const mergedRepos = repos.filter((r) => r.lifecycle === 'merged' || r.lifecycle === 'cleaned').length;
  const cleanedRepos = repos.filter((r) => r.lifecycle === 'cleaned').length;
  const crossRepo = tasks.filter((t) => t.crossRepo).length;

  const blocks = guardBlocks.filter((b) => b && typeof b.at === 'string' && (!since || b.at >= since));
  const byCategory = Object.fromEntries(GUARD_CATEGORIES.map((c) => [c, 0]));
  for (const b of blocks) byCategory[GUARD_CATEGORIES.includes(b.category) ? b.category : 'other'] += 1;

  return {
    schema: METRICS_SCHEMA,
    generatedAt: now().toISOString(),
    since: since ? since.slice(0, 10) : null,
    source: 'local task records and guard-block counter on this machine; no provider calls, no telemetry',
    tasks: {
      total: tasks.length, byLifecycle: states,
      crossRepo, crossRepoShare: ratio(crossRepo, tasks.length),
      excludedUndated: undated, unreadableRecords: invalidRecords,
    },
    repositories: {
      total: repos.length,
      published: repos.filter((r) => r.published).length,
      withPr: repos.filter((r) => r.pr).length,
      merged: mergedRepos, cleaned: cleanedRepos,
    },
    apply: {
      attempts, failures, failureRate: ratio(failures, attempts),
      tasksWithAttempts: applied.length, tasksWithoutCounters: tasks.length - applied.length,
      tasksRepeated, repeatApplyRate: ratio(tasksRepeated, applied.length),
    },
    pullRequests: {
      created: repos.filter((r) => r.pr).length,
      createAttempts: prCounted.length ? prAttempts : null,
      createSuccesses: prCounted.length ? prSuccesses : null,
      createSuccessRate: prCounted.length ? ratio(prSuccesses, prAttempts) : null,
      tasksWithCounters: prCounted.length, tasksWithoutCounters: tasks.length - prCounted.length,
    },
    cleanup: {
      // Of the repositories a provider reported merged, how many were cleaned up.
      mergedRepositories: mergedRepos, cleanedRepositories: cleanedRepos,
      completion: ratio(cleanedRepos, mergedRepos),
      tasksFullyCleaned: tasks.filter((t) => t.cleanedAt || t.state === 'merged').length,
    },
    timing: {
      startToFirstPr: timing(tasks.map((t) => elapsedMs(t.created, t.firstPrAt)), tasks.length),
      startToProviderMerge: timing(tasks.map((t) => elapsedMs(t.created, t.mergedAt)), tasks.length),
    },
    guard: { blocks: blocks.length, byCategory },
  };
}

const pct = (r) => (r === null ? 'n/a' : `${Math.round(r * 1000) / 10}%`);
const dur = (t) => (t.medianHours === null ? `n/a (0 of ${t.count + t.missing} tasks recorded both times)` : `${t.medianHours} h median over ${t.count} task(s), ${t.missing} without data`);

/** Human-readable lines; carries the same aggregates as the JSON, nothing more. */
export function metricsLines(m) {
  const s = m.tasks.byLifecycle;
  const lines = [
    `gojo metrics${m.since ? ` since ${m.since}` : ''} (local records only; nothing is sent anywhere)`,
    `tasks: ${m.tasks.total} (active ${s.active}, partially published ${s['partially-published']}, in review ${s['in-review']}, partially cleaned ${s['partially-cleaned']}, merged ${s.merged}); cross-repo ${m.tasks.crossRepo} (${pct(m.tasks.crossRepoShare)})`,
    `repositories: ${m.repositories.total} (published ${m.repositories.published}, with PR ${m.repositories.withPr}, merged ${m.repositories.merged}, cleaned ${m.repositories.cleaned})`,
    `apply: ${m.apply.attempts} attempt(s), ${m.apply.failures} failure(s) (${pct(m.apply.failureRate)}); repeated mutating applies in ${m.apply.tasksRepeated} of ${m.apply.tasksWithAttempts} task(s) (${pct(m.apply.repeatApplyRate)}); ${m.apply.tasksWithoutCounters} task(s) without counters`,
    `pull requests: ${m.pullRequests.created} recorded; create attempts ${m.pullRequests.createAttempts ?? 'n/a'}, successes ${m.pullRequests.createSuccesses ?? 'n/a'} (${pct(m.pullRequests.createSuccessRate)})`,
    `cleanup: ${m.cleanup.cleanedRepositories} of ${m.cleanup.mergedRepositories} merged repositories cleaned (${pct(m.cleanup.completion)}); ${m.cleanup.tasksFullyCleaned} task(s) fully cleaned`,
    `start -> first PR: ${dur(m.timing.startToFirstPr)}`,
    `start -> provider-reported merge: ${dur(m.timing.startToProviderMerge)}`,
    `guard blocks: ${m.guard.blocks}${m.guard.blocks ? ` (${Object.entries(m.guard.byCategory).filter(([, n]) => n).map(([c, n]) => `${c} ${n}`).join(', ')})` : ''}`,
  ];
  if (m.tasks.excludedUndated) lines.push(`excluded: ${m.tasks.excludedUndated} task record(s) with no usable date for --since`);
  if (m.tasks.unreadableRecords) lines.push(`unreadable task records: ${m.tasks.unreadableRecords} (not counted)`);
  return lines;
}
