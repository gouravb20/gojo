// Moving client-configured MCP servers into an environment's catalog, where the
// gateway serves them for this user. Shared by `gojo mcp move` and
// `gojo init-profile`.
import path from 'node:path';
import { fail, note, say, warn } from '../cli/output.mjs';
import { askYes } from '../cli/prompt.mjs';
import { readJsonStrict, withFileLock, writeJson } from '../core/files.mjs';
import { readSecrets, updateSecrets } from '../core/secrets.mjs';
import { secretsFile } from '../core/env.mjs';
import { rawDomain } from '../domain/store.mjs';
import { activeProfileName } from '../domain/profiles.mjs';
import { catalogServers } from './catalog.mjs';
import { manifestMcps, setLocalMcpSelection } from './selection.mjs';
import { convertClientServer, removeClientEntries } from './client-servers.mjs';

/** Profile kinds gojo may write into; bundled and Git-cached ones are read-only. */
export const WRITABLE_PROFILE_KINDS = ['workspace', 'home'];

export function assertWritableProfile(name, profile) {
  if (!profile) fail(`environment '${name}' was not found (gojo profile list)`);
  if (!WRITABLE_PROFILE_KINDS.includes(profile.info?.kind)) {
    if (profile.info?.kind === 'git') {
      fail(`environment '${name}' comes from Git and is read-only here; change it in its own repository, then run gojo sync --update-lock`);
    }
    fail(`environment '${name}' is bundled with gojo and read-only here; ` +
      `copy it into the workspace first: gojo profile create <name> --from ${name} --in-domain`);
  }
}

/**
 * Move `rows` (from discoverClientServers) into the catalog at `profileDir`.
 *   enable   add the routes to this machine's selection (domain.local.json)
 *   remove   'yes' | 'ask' | 'no': delete the hand-made client entries
 *            (after a backup); 'ask' asks once on a terminal
 *   replace  overwrite a catalog route of the same name with a different definition
 * Values go to the local credential store, never to the catalog or a log.
 * Returns { moved, removed }.
 */
export async function moveClientServers({ ws, rows, profileDir, profileName, enable = false, remove = 'no', replace = false }) {
  if (!rows.length) return { moved: [], removed: [] };
  const catFile = path.join(profileDir, 'mcp-catalog.json');
  const store = readSecrets();
  const converted = [];
  for (const row of rows) {
    const { route, secrets, notes } = convertClientServer(row.name, row.def, { store });
    for (const n of notes) note(n);
    if (!route) { warn(`${row.name}: skipped`); continue; }
    if (row.differs) note(`${row.name}: defined differently in ${row.clients.map((c) => c.client).join(', ')}; using the ${row.clients[0].client} definition`);
    converted.push({ row, route, secrets });
    Object.assign(store, secrets); // later rows must not reuse a name for another value
  }
  if (!converted.length) return { moved: [], removed: [] };

  // Locked read-modify-write: a concurrent edit of another route is kept.
  withFileLock(catFile, () => {
    const raw = readJsonStrict(catFile, { servers: {} });
    const doc = { servers: catalogServers(raw), ...(raw.hooks ? { hooks: raw.hooks } : {}) };
    for (const { row, route } of converted) {
      const existing = doc.servers[row.name];
      if (existing && JSON.stringify(existing) !== JSON.stringify(route) && !replace) {
        fail(`environment ${profileName} already has a route '${row.name}' with another definition; rerun with --replace to overwrite it`);
      }
    }
    for (const { row, route } of converted) doc.servers[row.name] = route;
    doc.servers = Object.fromEntries(Object.entries(doc.servers).sort(([a], [b]) => a.localeCompare(b)));
    writeJson(catFile, doc, false);
  });

  const values = Object.assign({}, ...converted.map((c) => c.secrets));
  if (Object.keys(values).length) {
    updateSecrets((current) => {
      for (const [k, v] of Object.entries(values)) {
        if (Object.hasOwn(current, k) && current[k] !== v) fail(`${secretsFile()} changed while moving; ${k} now holds another value - rerun the command`);
        current[k] = v;
      }
    });
  }
  const moved = converted.map((c) => c.row.name);
  say(`moved into environment ${profileName}: ${moved.join(', ')}`);
  note(`catalog: ${catFile}`);
  for (const { row, route } of converted) {
    note(`${row.name}: ${route.url ? 'http' : 'stdio'} route${route.requiredEnv?.length ? `, needs ${route.requiredEnv.join(', ')}` : ''}`);
  }
  if (Object.keys(values).length) note(`${Object.keys(values).length} value(s) stored in ${secretsFile()} (mode 0600); the environment holds only \${VAR} references`);

  if (!enable) return { moved, removed: [] };
  setLocalMcpSelection(ws, [...new Set([...manifestMcps(ws), ...moved])]);
  note(`enabled for you on this machine (domain.local.json); to share with the team: gojo add-mcp <name> declares it in domain.json`);

  const removable = converted.map((c) => c.row).filter((r) => r.clients.length);
  if (!removable.length) return { moved, removed: [] };
  const listing = removable.map((r) => `${r.name} (${r.clients.map((c) => `${c.client}: ${c.file}`).join('; ')})`);
  let go = remove === 'yes';
  if (remove === 'ask') {
    if (process.stdin.isTTY) {
      say('the gateway now serves these; the hand-made client entries would shadow its routes:');
      for (const line of listing) note(line);
      go = await askYes('Remove them from the client configs (each file is backed up first)?', true);
    }
  }
  if (!go) {
    note('client configs were not changed; remove these entries yourself, then run gojo mcp clients:');
    for (const line of listing) note(`  ${line}`);
    return { moved, removed: [] };
  }
  const removed = [];
  for (const row of removable) {
    for (const edit of removeClientEntries(row)) {
      note(`${row.name}: removed from ${edit.client} (${edit.file}); backup ${edit.backup}`);
      removed.push(edit);
    }
  }
  return { moved, removed };
}

/** True when this workspace serves routes from the environment named `name`. */
export const workspaceUsesProfile = (ws, name) => Boolean(rawDomain(ws)) && activeProfileName(ws) === name;
