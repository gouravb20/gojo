import fs from 'node:fs';
import path from 'node:path';
import { workspaceDir } from '../core/workspace.mjs';
import { DOMAIN_LOCAL_FILE, domainFile, rawDomain, readDomainLocal } from '../domain/store.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { declaredMcpServers, manifestMcps, setLocalMcpSelection } from '../mcp/selection.mjs';
import { askMcpSelection, clearLocalMcpSelection, gatewayControl, gwRunning, mcpCheck, mcpDown, mcpStatus, mcpTarget, mcpUp, parseMcpSelection, offerMissingMcpCredentials, readPrivateFile, reportMcpSelection, syncClients } from '../mcp/control.mjs';
import { catalog, catalogServers, resolveMcp, routeKind } from '../mcp/catalog.mjs';
import { updateSecrets } from '../core/secrets.mjs';
import { HERE, secretsFile, winNative } from '../core/env.mjs';
import { gatewayLogDir } from '../mcp/gateway.mjs';
import { spawnSync } from 'node:child_process';
import { buildBundle } from '../mcp/bundle-build.mjs';
import { bundleEnvironment, bundleEnvVar, bundleFileName, inspectBundle, parseSets, pruneBundleFiles, syncDeclaredBundleSources, userConfigFromEnv } from '../mcp/bundles.mjs';
import { ensureSshAccess } from '../ssh/access.mjs';
import { buildMcpManifest, manifestText } from '../mcp/manifest.mjs';
import { readJson, readJsonStrict, withFileLock, writeFileAtomic, writeJson } from '../core/files.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { activeProfileName, namedProfile } from '../domain/profiles.mjs';
import { USER, WORKSPACE, discoverClientServers } from '../mcp/client-servers.mjs';
import { assertWritableProfile, moveClientServers } from '../mcp/move.mjs';
import { CLIENT_IDS, CLIENT_LABELS, CLIENT_SCOPES, clientPlan, clientRegistrations, parseClientIds, setClientsEnabled } from '../mcp/client-state.mjs';
import { workspaceName } from '../mcp/manifest.mjs';
export async function cmdMcpUse(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!rawDomain(ws)) fail(`${domainFile(ws)} is missing; create the workspace first`);
  const flags = [opts.all && '--all', opts.declared && '--declared', opts.none && '--none', opts.reset && '--reset'].filter(Boolean);
  if (flags.length > 1) fail(`${flags.join(' and ')} are mutually exclusive`);
  const named = opts.positionals.slice(1);
  if (flags.length && named.length) fail(`${flags[0]} cannot be combined with route names`);
  const declared = declaredMcpServers(ws);
  if (opts.reset) {
    clearLocalMcpSelection(ws);
    reportMcpSelection(ws, { machineOverride: Object.hasOwn(readDomainLocal(ws).mcp || {}, 'servers') });
    return;
  }
  let names;
  if (opts.all) names = Object.keys(catalog(ws)).sort();
  else if (opts.declared) names = declared;
  else if (opts.none) names = [];
  else if (named.length) {
    const parsed = parseMcpSelection(named.join(','), { defaults: [], declared });
    if (parsed.error) fail(parsed.error);
    names = parsed.names;
  } else if (process.stdin.isTTY) {
    const local = readDomainLocal(ws);
    const defaults = Array.isArray(local.mcp?.servers) ? local.mcp.servers : declared;
    names = await askMcpSelection(ws, { defaults });
  } else {
    fail('usage: gojo mcp use <name...>|--all|--declared|--none|--reset (interactive selection needs a TTY)');
  }
  setLocalMcpSelection(ws, names);
  reportMcpSelection(ws, { machineOverride: true, promptFollows: true });
  await offerMissingMcpCredentials(ws);
}

/**
 * The combined route manifest, on stdout or in a file. A description of the
 * catalogs, not a live probe: it works with the gateway stopped and never
 * starts one. Credential values are redacted; only variable names remain.
 */
export function cmdMcpManifest(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const manifest = buildMcpManifest(ws, { target: mcpTarget(ws), all: Boolean(opts.all) });
  const text = manifestText(manifest);
  if (opts.out) {
    writeFileAtomic(opts.out, text, { mode: 0o600 });
    note(`wrote ${opts.out} (${manifest.servers.length} routes, credential values redacted)`);
    return;
  }
  process.stdout.write(text);
}

export function cmdMcpImport(opts) {
  let text;
  if (opts.from) text = fs.readFileSync(opts.from, 'utf8');
  else fail('usage: gojo mcp import --from <gateway .env> [--overwrite]');
  const wanted = new Set(Object.values(catalog()).flatMap((d) => d.requiredEnv || []));
  let added = 0; let kept = 0; let ignored = 0;
  updateSecrets((store) => {
    for (const line of text.split(/\r?\n/)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (!m) continue;
      if (!wanted.has(m[1])) { ignored++; continue; }
      if (store[m[1]] && !opts.overwrite) { kept++; continue; }
      const raw = m[2];
      let value;
      try { value = raw.startsWith('"') ? JSON.parse(raw) : raw.replace(/^'(.*)'$/, '$1'); }
      catch { value = raw; }
      store[m[1]] = String(value);
      added++;
    }
  });
  say(`imported ${added} credential(s) into ${secretsFile()}; kept ${kept} existing; ignored ${ignored} unrelated`);
}

/**
 * `gojo mcp token --header-json --token-file FILE`: hidden helper that Claude
 * Code runs as a `headersHelper` (an out-of-band command, not an agent tool).
 * It reads only FILE - an absolute path to a private (0600), user-owned regular
 * file holding a gateway token - and prints the flat header object Claude Code
 * expects. It reads no environment, prints nothing else and never logs the token.
 */
export function cmdMcpToken(opts) {
  if (!opts.headerJson) fail('gojo mcp token only supports --header-json (it exists for Claude Code headersHelper)');
  const file = opts.tokenFile;
  if (!file || !path.isAbsolute(file)) fail('gojo mcp token --header-json needs --token-file with an absolute path');
  const token = readPrivateFile(file, 4096)?.trim();
  // A gateway token is URL-safe base64; refusing anything else keeps this from echoing arbitrary private files.
  if (!token || !/^[A-Za-z0-9_-]{16,512}$/.test(token)) fail(`${file} is not a private (0600) gateway token file owned by you`);
  process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${token}` })}\n`);
}

export async function run(opts) {
  const sub = opts.positionals[0] || 'status';
  if (sub === 'token') return cmdMcpToken(opts);
  if (sub === 'up') return mcpUp({ force: opts.force, verify: opts.verify });
  if (sub === 'restart') return mcpUp({ force: true, verify: opts.verify });
  if (sub === 'down') return mcpDown({ explain: true });
  if (sub === 'status') return mcpStatus();
  if (sub === 'clients') {
    const ws = opts.workspacePath || workspaceDir();
    if (!rawDomain(ws)) fail(`no domain.json in ${ws}`);
    // --json only ever reports: a script asking for JSON never gets a write.
    if (opts.status || opts.json) return cmdMcpClientsStatus(ws, opts);
    if (!(await syncClients(ws))) process.exitCode = 1;
    return;
  }
  if (sub === 'enable' || sub === 'disable') return cmdMcpClientToggle(opts, sub === 'enable');
  if (sub === 'use') return cmdMcpUse(opts);
  if (sub === 'manifest') return cmdMcpManifest(opts);
  if (sub === 'import') return cmdMcpImport(opts);
  if (sub === 'logs') {
    const file = path.join(gatewayLogDir(), 'custom-mcps.log');
    if (!fs.existsSync(file)) return fail(`no gateway log at ${file}`);
    if (opts.follow) {
      if (winNative) return fail('mcp logs -f is not supported on native Windows; omit -f');
      const r = spawnSync('tail', ['-f', '-n', '100', file], { stdio: 'inherit' });
      process.exitCode = r.status || 0;
    } else {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      process.stdout.write(`${lines.slice(-101).join('\n')}\n`);
    }
    return;
  }
  if (sub === 'check') {
    const t = mcpTarget();
    if (!gwRunning(t)) fail("gateway is not running; run 'gojo mcp up'");
    const requested = opts.positionals.slice(1);
    const names = requested.length ? requested.map(resolveMcp) : manifestMcps();
    if (!names.length) fail('no MCP servers selected; run gojo add-mcp <name> or gojo mcp check <name>');
    return mcpCheck(t, names);
  }
  if (sub === 'bundle') return cmdMcpBundle(opts);
  if (sub === 'move') return cmdMcpMove(opts);
  return fail(`unknown mcp subcommand: ${sub} (up|down|restart|status|use|enable|disable|clients|check|logs|import|bundle|move|manifest)`);
}

/**
 * `gojo mcp enable|disable <name...> [--client ID]...`: per-client intent for
 * routes this workspace selects, kept in domain.local.json (mcp.clients, a
 * denylist), then the named clients' configs are synced. No --client means all
 * four. The served route set does not change, so the gateway keeps running.
 */
export async function cmdMcpClientToggle(opts, enabled) {
  const ws = opts.workspacePath || workspaceDir();
  if (!rawDomain(ws)) fail(`${domainFile(ws)} is missing; run this inside a workspace`);
  const verb = enabled ? 'enable' : 'disable';
  const names = opts.positionals.slice(1);
  if (!names.length) fail(`usage: gojo mcp ${verb} <name...> [--client ID]... (clients: ${CLIENT_IDS.join(', ')})`);
  const clients = parseClientIds(opts.clients);
  const { changes } = setClientsEnabled(ws, names, clients, enabled);
  const where = clients.length === CLIENT_IDS.length ? 'every client' : clients.map((id) => CLIENT_LABELS[id]).join(', ');
  if (changes.length) say(`${enabled ? 'enabled' : 'disabled'} ${names.join(', ')} for ${where} (${DOMAIN_LOCAL_FILE}, this machine only)`);
  else note(`${names.join(', ')} already ${enabled ? 'enabled' : 'disabled'} for ${where}`);
  if (!enabled && clients.some((id) => CLIENT_SCOPES[id] === 'user')) {
    note('Cursor, Claude Desktop and Codex are shared by every workspace on this machine; the last workspace to sync them wins');
  }
  // Re-sync the named clients even when nothing changed: it repairs a config
  // edited by hand since. Only gojo's own entries are ever removed.
  if (!(await syncClients(ws, { clients }))) process.exitCode = 1;
}

/** `gojo mcp clients --status [--json]`: per-client intent against what each client config holds. Read-only. */
export function cmdMcpClientsStatus(ws, opts) {
  const plan = clientPlan(ws);
  const registered = clientRegistrations(ws);
  const servers = plan.selected.map((name) => ({
    name,
    enabled: { ...plan.servers[name] },
    registered: Object.fromEntries(CLIENT_IDS.map((id) => [id, Boolean(registered[id][name])])),
  }));
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({
      schema: 1,
      workspace: { name: workspaceName(ws), path: ws },
      clients: CLIENT_IDS.map((id) => ({ id, label: CLIENT_LABELS[id], scope: CLIENT_SCOPES[id] })),
      servers,
    }, null, 2)}\n`);
    return;
  }
  say(`MCP clients of ${workspaceName(ws)} (${servers.length} selected route${servers.length === 1 ? '' : 's'})`);
  if (!servers.length) { note('this workspace selects no MCP servers (gojo mcp use <name...>)'); return; }
  const cell = (s, id) => (s.enabled[id] ? (s.registered[id] ? 'on' : 'on, not synced') : (s.registered[id] ? 'off, still listed' : 'off'));
  const width = Math.max(4, ...servers.map((s) => s.name.length)) + 2;
  const colWidth = Math.max(...CLIENT_IDS.map((id) => CLIENT_LABELS[id].length), ...servers.flatMap((s) => CLIENT_IDS.map((id) => cell(s, id).length))) + 2;
  note(`${'name'.padEnd(width)}${CLIENT_IDS.map((id) => CLIENT_LABELS[id].padEnd(colWidth)).join('').trimEnd()}`);
  for (const s of servers) note(`${s.name.padEnd(width)}${CLIENT_IDS.map((id) => cell(s, id).padEnd(colWidth)).join('').trimEnd()}`);
  const drift = servers.some((s) => CLIENT_IDS.some((id) => s.enabled[id] !== s.registered[id]));
  note(drift
    ? "'not synced' and 'still listed' are fixed by gojo mcp clients (a hand-made entry is never removed)"
    : 'every client matches this workspace\'s choices');
  note('change a client: gojo mcp disable <name> --client cursor; gojo mcp enable <name> re-enables it everywhere');
}

/**
 * `gojo mcp move <name...>`: take MCP servers configured directly in a client
 * (user scope by default, or this workspace's own client configs) into the
 * active environment's catalog, enable them for this user on this machine and
 * replace the hand-made client entries with the gateway's routes.
 */
export async function cmdMcpMove(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!rawDomain(ws)) fail(`${domainFile(ws)} is missing; run this inside a workspace`);
  const to = opts.to || 'profile';
  if (to !== 'profile') fail(`--to ${to}: MCP servers can only move into the environment (--to profile)`);
  const from = opts.from || USER;
  if (![USER, WORKSPACE].includes(from)) fail(`--from ${from}: use user or workspace`);
  const names = opts.positionals.slice(1);
  const found = discoverClientServers(ws, from);
  if (!names.length) {
    say(`MCP servers configured directly in ${from === USER ? 'your clients' : 'this workspace\'s client configs'} (${found.length}):`);
    for (const row of found) note(`${row.name.padEnd(24)} ${row.kind.padEnd(6)} ${row.clients.map((c) => c.client).join(', ')}`);
    if (!found.length) note('none (gateway routes are already served by gojo)');
    else note('move them with: gojo mcp move <name...>' + (from === WORKSPACE ? ' --from workspace' : ''));
    return;
  }
  const rows = names.map((name) => found.find((r) => r.name === name)
    || fail(`'${name}' is not configured directly in ${from === USER ? 'your user-scope clients' : 'this workspace\'s client configs'} (gojo mcp move${from === WORKSPACE ? ' --from workspace' : ''} lists them)`));
  const profileName = activeProfileName(ws);
  const profile = namedProfile(ws, profileName);
  assertWritableProfile(profileName, profile);
  const remove = opts.yes ? 'yes' : process.stdin.isTTY ? 'ask' : 'no';
  const { removed } = await moveClientServers({ ws, rows, profileDir: profile.dir, profileName, enable: true, remove, replace: opts.replace });
  // Only once the hand-made entries are gone can the gateway entry take the name.
  if (!removed.length) return;
  try {
    if (!(await syncClients(ws))) warn('client registration reported problems; see above (gojo mcp clients retries)');
  } catch (e) {
    warn(`clients not registered yet: ${e.message}; run gojo mcp clients`);
  }
}

export async function cmdMcpBundle(opts) {
  const sub = opts.positionals[1] || 'list';
  if (sub === 'build') {
    const src = opts.positionals[2] || fail('usage: gojo mcp bundle build <source-dir> [--out DIR]');
    let built;
    try { built = buildBundle(src, opts.out || '.', { fileName: bundleFileName }); } catch (e) { return fail(e.message); }
    // The engine is the judge of what a valid bundle is: reject what it would refuse at load time.
    const checked = gatewayControl().run(['--inspect-bundle', built.file]);
    if (checked.status !== 0) {
      if (!built.unchanged) fs.rmSync(built.file, { force: true });
      return fail(`${path.basename(built.file)} was not kept: ${(checked.stderr || checked.stdout || 'not a valid .mcpb bundle').trim().replace(/^gojo-mcp: /, '')}`);
    }
    const info = JSON.parse(checked.stdout);
    if (info.sha256 !== built.sha256) return fail(`the engine read a different hash (${info.sha256}) than the one built (${built.sha256}); nothing to pin`);
    const shown = path.relative(process.cwd(), built.file) || built.file;
    say(`${built.unchanged ? 'already built' : 'built'} ${shown}`);
    note(`${info.display_name || built.name} ${built.version} (${built.name}, ${info.server_type}); ${built.files} files, ${(built.bytes / 1024).toFixed(1)} KiB`);
    note(`sha256:    ${built.sha256}`);
    note('pin it in the environment catalog (mcp-catalog.json), under the route that uses it:');
    note(`  "mcpb": "./bundles/${path.basename(built.file)}", "sha256": "${built.sha256}"`);
    note(`or add it to this environment now: gojo mcp bundle add ${shown} --name ROUTE`);
    note('a bundle repository: commit the file, open the pull request, then bump the commit pin of its bundleSources entry (gojo sync --update-lock)');
    return;
  }
  if (sub === 'inspect') {
    const file = opts.positionals[2] || fail('usage: gojo mcp bundle inspect <file.mcpb>');
    const b = inspectBundle(path.resolve(file));
    say(`${b.display_name} ${b.version} (${b.name}, ${b.server_type}, manifest ${b.manifest_version})`);
    if (b.description) note(b.description);
    note(`sha256:    ${b.sha256}`);
    note(`platforms: ${b.platforms.length ? b.platforms.join(', ') : 'all'}${b.compatible ? '' : ` (not ${process.platform})`}`);
    for (const [rt, range] of Object.entries(b.runtimes || {})) note(`runtime:   ${rt} ${range}`);
    for (const [k, spec] of Object.entries(b.user_config)) {
      const flags = [spec.type, spec.required ? 'required' : 'optional', spec.sensitive ? 'sensitive' : '',
        spec.multiple ? 'multiple' : '', spec.default !== undefined ? `default ${JSON.stringify(spec.default)}` : ''].filter(Boolean);
      note(`config:    ${k} (${flags.join(', ')})`);
    }
    if (b.tools.length) note(`tools:     ${b.tools.join(', ')}`);
    return;
  }

  if (sub === 'sync') {
    const ws = workspaceDir();
    await ensureSshAccess(ws); // the loud path keeps the clear missing-key message setup no longer gives
    const resolutions = syncDeclaredBundleSources(ws);
    if (!resolutions.length) note('no bundleSources declared in the environment or workspace');
    return;
  }

  const env = bundleEnvironment();
  const { ws, dir, catFile, doc } = env;
  const rel = (f) => path.relative(HERE, f).startsWith('..') ? f : path.relative(HERE, f);

  if (sub === 'list') {
    const names = Object.keys(doc.servers).filter((n) => doc.servers[n].mcpb).sort();
    say(`bundle routes of environment ${env.name} (${names.length}) in ${rel(catFile)}`);
    if (!names.length) { note('none; add one with gojo mcp bundle add <file.mcpb>'); return; }
    const d = mcpTarget().describe({ all: true });
    const needed = new Set(manifestMcps());
    const corrupt = [];
    // resolve_bundle returns metadata for environmental unavailability
    // (platform, runtime or credentials). Read/pin/manifest failures have no
    // metadata, so classify by the engine's structure, not error text. An
    // older engine that reports no `bundles` map falls back to the historical
    // phrase heuristic rather than treating every route as corrupt.
    const infos = d.bundles && typeof d.bundles === 'object' ? d.bundles : null;
    for (const n of names) {
      const b = (infos ? infos[n] : null) || {};
      const why = d.unavailable?.[n] || '';
      const state = why ? `unavailable: ${why}` : 'ok';
      const integrity = infos ? !infos[n] : /catalog pins|sha256|bundle not found|not a valid|corrupt/i.test(why);
      if (why && integrity) corrupt.push(n);
      note(`${n.padEnd(30)} ${`${b.name}@${b.version}`.padEnd(24)} ${String(b.type).padEnd(7)} ${String(b.sha256).slice(0, 12)}  ${(needed.has(n) ? 'needed' : '-').padEnd(7)} ${state}`);
    }
    if (corrupt.length) {
      process.stderr.write(`error: bundle integrity check failed for ${corrupt.join(', ')} (re-sync or re-add the bundle)\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'add') {
    const file = opts.positionals[2] || fail('usage: gojo mcp bundle add <file.mcpb> [--name ROUTE] [--set key=value]... [--replace]');
    const src = path.resolve(file);
    if (!fs.existsSync(src)) fail(`no such bundle: ${src}`);
    const b = inspectBundle(src);
    const name = opts.name || b.name.toLowerCase();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`'${name}' is not a valid route name; pass --name`);
    let prev = doc.servers[name];
    if (prev && !prev.mcpb && !opts.replace) {
      fail(`'${name}' is already a ${routeKind(prev)} route of environment ${env.name}; pass --replace to turn it into this bundle, or --name to add another route`);
    }
    if (!b.compatible) warn(`${b.name} supports ${b.platforms.join(', ')}; it is registered but will not be served on ${process.platform}`);

    const sets = parseSets(opts.set);
    for (const k of Object.keys(sets)) {
      if (!b.user_config[k]) fail(`--set ${k}: the bundle declares no such user_config (${Object.keys(b.user_config).join(', ') || 'none'})`);
      if (b.user_config[k].sensitive) fail(`--set ${k}: sensitive values never go into the catalog; gojo asks for them and keeps them in ${secretsFile()}`);
    }
    const carried = prev && !prev.mcpb ? userConfigFromEnv(b, prev.env) : { mapped: {}, rest: prev?.env || {} };
    const userConfig = {};
    const requiredEnv = [];
    const optionalEnv = [];
    for (const [key, spec] of Object.entries(b.user_config)) {
      if (key in sets) {
        userConfig[key] = spec.multiple ? sets[key].split(',').map((v) => v.trim()).filter(Boolean) : sets[key];
        continue;
      }
      const kept = prev?.mcpb ? prev.user_config?.[key] : carried.mapped[key];
      const value = kept !== undefined ? kept
        : (spec.sensitive || (spec.required && spec.default === undefined)) ? `\${${bundleEnvVar(name, key)}}` : undefined;
      if (value === undefined) continue;
      userConfig[key] = value;
      for (const m of String(value).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) (spec.required ? requiredEnv : optionalEnv).push(m[1]);
    }

    const bundleDir = path.join(dir, 'bundles');
    fs.mkdirSync(bundleDir, { recursive: true });
    const dest = path.join(bundleDir, bundleFileName(b));
    if (path.resolve(src) !== dest && !fs.existsSync(dest)) {
      const tmp = `${dest}.tmp-${process.pid}`;
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
    }
    const keep = Object.fromEntries(Object.entries(prev || {}).filter(([k]) => ['allow_tools', 'tool_defaults', 'auto_init'].includes(k)));
    const extraEnv = carried.rest;
    // Credentials the kept policy or env still uses (e.g. tool_defaults) stay required.
    const stillUsed = JSON.stringify([keep, extraEnv]).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g);
    for (const m of stillUsed) if ((prev?.requiredEnv || []).includes(m[1])) requiredEnv.push(m[1]);
    const entry = {
      ...keep,
      mcpb: `./bundles/${path.basename(dest)}`,
      sha256: b.sha256,
      ...(Object.keys(userConfig).length ? { user_config: userConfig } : {}),
      ...(Object.keys(extraEnv).length ? { env: extraEnv } : {}),
      ...(requiredEnv.length ? { requiredEnv: [...new Set(requiredEnv)].sort() } : {}) };
    // Re-read the catalog under the lock so a concurrent edit of another route
    // is kept; our own route must be unchanged since it was planned.
    withFileLock(catFile, () => {
      const freshRaw = readJsonStrict(catFile, { servers: {} });
      const fresh = { servers: catalogServers(freshRaw), ...(freshRaw.hooks ? { hooks: freshRaw.hooks } : {}) };
      prev = fresh.servers[name];
      if (JSON.stringify(fresh.servers[name] ?? null) !== JSON.stringify(doc.servers[name] ?? null)) {
        fail(`${catFile} changed while adding ${name}; rerun the command`);
      }
      fresh.servers[name] = entry;
      fresh.servers = Object.fromEntries(Object.entries(fresh.servers).sort(([a], [b2]) => a.localeCompare(b2)));
      writeJson(catFile, fresh, false);
      doc.servers = fresh.servers;
    });
    pruneBundleFiles(dir, doc);

    say(`${prev ? (prev.mcpb ? 'updated' : 'replaced') : 'added'} MCP ${name} in environment ${env.name}: ${b.display_name} ${b.version} (${b.server_type})`);
    note(`bundle:  ${rel(dest)} (sha256 ${b.sha256.slice(0, 12)})`);
    note(`catalog: ${rel(catFile)}`);
    for (const [key, value] of Object.entries(userConfig)) note(`config:  ${key} = ${JSON.stringify(value)}`);
    if (Object.keys(extraEnv).length) note(`env kept from the old route: ${Object.keys(extraEnv).join(', ')}`);
    if (optionalEnv.length) note(`optional credentials (not prompted): ${[...new Set(optionalEnv)].join(', ')}`);
    if (!b.compatible) { note(`not served on ${process.platform}; available on ${b.platforms.join('/')}`); return; }
    if (manifestMcps().includes(name)) {
      note('this workspace needs it (domain.json mcp.servers)');
      if (gwRunning(gatewayControl()) && !opts.noStart) await mcpUp();
    } else {
      note(`available to every workspace on ${env.name}; to use it here: gojo add-mcp ${name}`);
    }
    return;
  }

  if (sub === 'remove') {
    const name = opts.positionals[2] || fail('usage: gojo mcp bundle remove <route>');
    const entry = doc.servers[name];
    if (!entry?.mcpb) fail(`'${name}' is not a bundle route of environment ${env.name} (gojo mcp bundle list)`);
    withFileLock(catFile, () => {
      const freshRaw = readJsonStrict(catFile, { servers: {} });
      const fresh = { servers: catalogServers(freshRaw), ...(freshRaw.hooks ? { hooks: freshRaw.hooks } : {}) };
      if (!fresh.servers[name]?.mcpb) fail(`'${name}' is not a bundle route of environment ${env.name} (gojo mcp bundle list)`);
      delete fresh.servers[name];
      writeJson(catFile, fresh, false);
      doc.servers = fresh.servers;
    });
    pruneBundleFiles(dir, doc);
    say(`removed MCP ${name} from environment ${env.name}`);
    let droppedFromDomain = false;
    if (fs.existsSync(domainFile(ws))) {
      updateDomain(ws, (domain) => {
        if (!domain.mcp?.servers?.includes(name)) return null;
        domain.mcp.servers = domain.mcp.servers.filter((n) => n !== name);
        droppedFromDomain = true;
        return domain;
      });
    }
    if (droppedFromDomain) note(`no longer needed by this workspace (removed from ${path.relative(ws, domainFile(ws))})`);
    const claudeFile = path.join(ws, '.mcp.json');
    const mcpDoc = readJson(claudeFile, null); // a corrupt file reads as null and is left untouched
    if (mcpDoc?.mcpServers?.[name]) { delete mcpDoc.mcpServers[name]; writeJson(claudeFile, mcpDoc); }
    if (gwRunning(gatewayControl())) await mcpUp();
    return;
  }
  return fail(`unknown bundle subcommand: ${sub} (add|build|list|inspect|remove)`);
}
