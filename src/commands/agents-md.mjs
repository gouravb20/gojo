import path from 'node:path';
import { requireWorkspace } from '../services/status.mjs';
import { loadDomain } from '../domain/load.mjs';
import { syncAgentsMd } from '../agent-files.mjs';
import { note, warn } from '../cli/output.mjs';
export function run(opts) {
  const ws = requireWorkspace(opts);
  const domain = loadDomain(ws);
  const changed = syncAgentsMd(ws, domain, { check: Boolean(opts.check) });
  if (opts.check) {
    if (changed.length) { for (const f of changed) warn(`${path.relative(ws, f)}: managed gojo block is out of date (run gojo agents-md)`); process.exitCode = 1; } else note('managed gojo blocks are current');
    return;
  }
  if (changed.length) for (const f of changed) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  else note('CLAUDE.md managed block already up to date');
}
