import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { DOMAIN_LOCAL_FILE, rawDomain, readDomainLocal } from '../domain/store.mjs';
import { deepMerge } from '../domain/profiles.mjs';
import { readJsonStrict, withFileLock, writeJson } from '../core/files.mjs';
import { assertNoSymlinkBelow } from '../core/paths.mjs';
import { validateDomainLocal } from '../domain/load.mjs';
export const manifestMcps = (ws = workspaceDir()) => {
  const raw = rawDomain(ws);
  if (raw) {
    const domain = deepMerge(raw, readDomainLocal(ws));
    if (domain.mcp?.servers) return domain.mcp.servers;
  }
  return [];
};

export const neededVars = (names, cat) => [...new Set(names.flatMap((n) => (cat[n] || {}).requiredEnv || []))].sort();

// domain.json mcp.servers is the shared set the workspace needs; a machine may
// narrow it in domain.local.json. deepMerge replaces arrays wholesale, so the
// local subset is the effective selection for client registration, gateway
// routes, doctor and credentials with no further plumbing.
export function declaredMcpServers(ws = workspaceDir()) {
  return [...new Set(rawDomain(ws)?.mcp?.servers || [])].sort();
}

/**
 * Locked read-modify-write of domain.local.json. `mutate` receives the parsed
 * document and returns the next one (or null to leave it untouched); other
 * machine overrides are preserved, the result is validated before writing, and
 * a symlinked file or parent directory is refused.
 */
export function updateDomainLocal(ws, mutate) {
  const file = path.join(ws, DOMAIN_LOCAL_FILE);
  return withFileLock(file, () => {
    assertNoSymlinkBelow(ws, file, DOMAIN_LOCAL_FILE);
    const doc = fs.existsSync(file) ? readJsonStrict(file, {}) : {};
    const next = mutate(doc);
    if (!next) return doc;
    validateDomainLocal(next);
    writeJson(file, next, false);
    return next;
  });
}

export function setLocalMcpSelection(ws, names) {
  updateDomainLocal(ws, (doc) => ({ ...doc, mcp: { ...(doc.mcp || {}), servers: [...new Set(names)].sort() } }));
}
