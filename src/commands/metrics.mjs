// gojo metrics: aggregate pilot metrics from this workspace's local task
// records and guard-block counter. Read-only, offline and private: no gh/az
// call, no network, nothing written, and no identifiers in the output.
import fs from 'node:fs';
import { fail, note, say, softly } from '../cli/output.mjs';
import { requireWorkspace } from '../services/status.mjs';
import { listTaskRecords, taskRecordsDir } from '../tasks/record.mjs';
import { computeMetrics, metricsLines, parseSince } from '../tasks/metrics.mjs';
import { readGuardBlocks } from '../hooks/infra.mjs';

/** The metrics document for one workspace; `now` and `stateDir` are injectable for tests. */
export function workspaceMetrics(ws, { since = null, now = () => new Date(), stateDir } = {}) {
  let records = [];
  try { records = softly(() => listTaskRecords(ws, { strict: false })); } catch { records = []; }
  const dir = taskRecordsDir(ws);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length : 0;
  const guardBlocks = readGuardBlocks(ws, stateDir ? { dir: stateDir } : {});
  return computeMetrics({ records, guardBlocks, invalidRecords: Math.max(0, files - records.length), since, now });
}

export async function run(opts) {
  const ws = requireWorkspace(opts);
  let since;
  try { since = parseSince(opts.since); } catch (e) { fail(e.message); }
  const metrics = workspaceMetrics(ws, { since });
  if (opts.json) { process.stdout.write(`${JSON.stringify(metrics, null, 2)}\n`); return; }
  const lines = metricsLines(metrics);
  say(lines[0]);
  for (const line of lines.slice(1)) note(line);
}
