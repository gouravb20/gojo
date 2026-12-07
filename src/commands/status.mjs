import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { domainFile } from '../domain/store.mjs';
import { VERSION } from '../core/env.mjs';
import { note, say, warn } from '../cli/output.mjs';
import { buildStatus, statusLines } from '../services/status.mjs';
export async function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) {
    if (opts.json) process.stdout.write(`${JSON.stringify({ gojo: VERSION, workspace: null, reason: 'not a gojo workspace' })}\n`);
    else warn(`${ws} is not a gojo workspace (no domain.json)`);
    process.exitCode = 1;
    return;
  }
  const status = await buildStatus(ws);
  if (opts.json) { process.stdout.write(`${JSON.stringify(status, null, 2)}\n`); return; }
  say(statusLines(status)[0]);
  for (const line of statusLines(status).slice(1)) note(line);
  for (const g of status.worktrees) for (const w of g.worktrees) note(`worktree ${w.agent}  ${w.branch || '(detached)'}${w.dirty ? '  (uncommitted changes)' : ''}  ${w.path}`);
  note(`CLAUDE.md block: ${status.agents.claudeMd}; hooks: workspace ${status.agents.hooks.workspace ? 'installed' : 'not installed'}, user ${status.agents.hooks.user ? 'installed' : 'not installed'}`);
}
