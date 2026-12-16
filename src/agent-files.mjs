import * as agent from './agent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeRepo, slashTrim } from './domain/load.mjs';
import { assertNoSymlinkBelow } from './core/paths.mjs';
import { fail, note, warn } from './cli/output.mjs';
import { writeFileAtomic } from './core/files.mjs';
import { manageHooks } from './hooks/infra.mjs';
import { detectGojoPlugin, GOJO_PLUGIN_ID } from './plugins/claude-code.mjs';
export const agentsMdFiles = (ws) => ['CLAUDE.md', ...(fs.existsSync(path.join(ws, 'AGENTS.md')) ? ['AGENTS.md'] : [])].map((n) => path.join(ws, n));

export function renderAgentsBlock(ws, domain) {
  return agent.renderManagedBlock({
    repositories: (domain.repositories.items || []).map(normalizeRepo).map((r) => ({ path: r.path, ref: r.ref, description: r.description })),
    docs: slashTrim(domain.context.source), wiki: slashTrim(domain.wiki?.path || 'wiki'),
    artifacts: slashTrim(domain.artifacts?.path || 'artifacts'), root: slashTrim(domain.repositories.root) });
}

/** 'current' | 'stale' | 'missing' for the workspace's CLAUDE.md. */
export function agentsMdState(ws, domain) {
  const file = path.join(ws, 'CLAUDE.md');
  if (!fs.existsSync(file)) return 'missing';
  try {
    const { changed } = agent.applyManagedBlock(fs.readFileSync(file, 'utf8'), renderAgentsBlock(ws, domain));
    return changed ? (/gojo:begin/.test(fs.readFileSync(file, 'utf8')) ? 'stale' : 'missing') : 'current';
  } catch { return 'stale'; }
}

/** Write (or with check, only compare) the managed block; returns the files that changed or differ. */
export function syncAgentsMd(ws, domain, { check = false } = {}) {
  const block = renderAgentsBlock(ws, domain);
  const changed = [];
  for (const file of agentsMdFiles(ws)) {
    assertNoSymlinkBelow(ws, file, path.basename(file));
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    let result;
    try { result = agent.applyManagedBlock(before, block); } catch (e) { fail(`${file}: ${e.message}`); }
    if (!result.changed) continue;
    changed.push(file);
    if (!check) writeFileAtomic(file, result.text);
  }
  return changed;
}

/** Sync's share of the agent setup: the CLAUDE.md block and the workspace hooks. */
export function syncAgentFiles(ws, domain, { detectPlugin = detectGojoPlugin } = {}) {
  for (const f of syncAgentsMd(ws, domain)) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  const plugin = detectPlugin({ cwd: ws });
  if (plugin.error) warn(`could not verify whether ${GOJO_PLUGIN_ID} is enabled (${plugin.error}); standalone workspace hooks will be synced and may duplicate plugin hooks`);
  if (plugin.enabled) {
    note(`skipped standalone workspace hooks: ${GOJO_PLUGIN_ID} supplies them`);
    return;
  }
  try { if (manageHooks('workspace', ws)) note('installed gojo hooks in .claude/settings.local.json'); }
  catch (e) { warn(`gojo hooks were not installed (${e.message}): main-clone and credential protections are OFF; fix it and run gojo hooks install`); }
}
