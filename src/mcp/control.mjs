import path from 'node:path';
import readline from 'node:readline/promises';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import { workspaceDir } from '../core/workspace.mjs';
import { catalog, catalogAliases, catalogFiles, catalogWarnings, resolveCatalog, routeKind } from './catalog.mjs';
import { declaredMcpServers, manifestMcps, neededVars, setLocalMcpSelection, updateDomainLocal } from './selection.mjs';
import { readSecrets, updateSecrets } from '../core/secrets.mjs';
import { readJson, tryChmod, writeFileAtomic, writeJson } from '../core/files.mjs';
import { fail, note, say, sleep, warn } from '../cli/output.mjs';
import { activeProfileDir, activeProfileName } from '../domain/profiles.mjs';
import { DOMAIN_LOCAL_FILE, rawDomain, readDomainLocal } from '../domain/store.mjs';
import { cfg, gatewayBase, HERE, hasCmd, posixPath, secretsFile, shellQuote, stateDir, VERSION, winNative } from '../core/env.mjs';
import { GATEWAY_ENV_ALLOW, routeCredentialNames } from '../core/credential-names.mjs';
import { engineSource, GATEWAY_SCRIPT, gatewayHome, gatewayLogDir, gatewayManifestUrl, gatewayPidFile, gatewayRoutePath, gatewayRunDir, mcpPort, PROFILE_SEGMENT_RE } from './gateway.mjs';
import { mcpManifestFile, writeMcpManifest } from './manifest.mjs';
import { claudeConfigDir } from '../plugins/stage.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { bundleCacheRoot, bundleSearchPath } from '../mcpb-sources.mjs';
import { assertWorkspaceStillTrusted, gateWorkspaceTrust } from '../services/trust-gate.mjs';
import { ensureIgnoreRules } from '../domain/layout.mjs';
import { askYes } from '../cli/prompt.mjs';
import { artifactsMapFile, artifactsServeDir, artifactsWorkspaceName, servableArtifacts, writeArtifactsMap } from './artifacts.mjs';
import { artifactsPreference } from './features.mjs';
import { CLIENT_IDS, claudeCodeUrlStyle, clientPlan } from './client-state.mjs';
/**
 * One row per MCP: available (in the environment), needed (domain.json
 * mcp.servers), configured (credentials stored + Claude Code entry), and
 * whether this machine can serve it (platform / runtime / required values).
 */
export function mcpInventory(ws = workspaceDir()) {
  const cat = catalog(ws);
  const needed = new Set(manifestMcps(ws));
  const store = readSecrets();
  const claude = readJson(path.join(ws, '.mcp.json'), {}).mcpServers || {};
  let unavailable = {};
  let bundles = {};
  try { ({ unavailable, bundles } = mcpTarget(ws).describe({ all: true })); } catch { /* no python / bad catalog: columns stay blank */ }
  const rows = Object.entries(cat).sort(([a], [b]) => a.localeCompare(b)).map(([name, def]) => {
    const missing = (def.requiredEnv || []).filter((v) => !store[v] && !process.env[v]);
    return {
      name, kind: routeKind(def), needed: needed.has(name),
      configured: missing.length === 0 && Boolean(claude[name]), missing,
      bundle: bundles[name] ? `${bundles[name].name}@${bundles[name].version}` : '',
      // a missing credential is 'not configured', not a property of this machine
      unavailable: /^required user_config /.test(unavailable[name] || '') ? '' : unavailable[name] || '' };
  });
  const unknown = [...needed].filter((n) => !(n in cat)).sort();
  return { rows, unknown };
}

export function clearLocalMcpSelection(ws) {
  return updateDomainLocal(ws, (doc) => {
    if (!doc.mcp || !Object.hasOwn(doc.mcp, 'servers')) return null;
    const mcp = { ...doc.mcp };
    delete mcp.servers;
    const next = { ...doc };
    if (Object.keys(mcp).length) next.mcp = mcp; else delete next.mcp;
    return next;
  });
}

/** Parse an interactive/flag answer into route names. 'all' = the shared declared set. */
export function parseMcpSelection(answer, { defaults, declared }) {
  const cat = catalog();
  const text = String(answer ?? '').trim();
  if (!text) return { names: defaults };
  const lower = text.toLowerCase();
  if (lower === 'all') return { names: Object.keys(cat).sort() };
  if (lower === 'declared') return { names: declared };
  if (lower === 'none') return { names: [] };
  const names = [];
  const bad = [];
  for (const want of text.split(',').map((s) => s.trim()).filter(Boolean)) {
    const hit = Object.keys(cat).find((k) => k === want) || Object.keys(cat).find((k) => k.toLowerCase() === want.toLowerCase());
    if (hit) names.push(hit); else bad.push(want);
  }
  if (bad.length) return { error: `unknown MCP route${bad.length > 1 ? 's' : ''}: ${bad.join(', ')} (run gojo mcps to list them)` };
  return { names: [...new Set(names)].sort() };
}

export async function askMcpSelection(ws, { defaults, declared = declaredMcpServers(ws) }) {
  const cat = catalog();
  const declaredSet = new Set(declared);
  say(`MCP routes of environment ${activeProfileName(ws)} (${Object.keys(cat).length}):`);
  for (const name of Object.keys(cat).sort()) {
    const marks = [declaredSet.has(name) ? 'declared by domain.json' : '', defaults.includes(name) ? 'selected' : ''].filter(Boolean);
    note(`${name}${marks.length ? `  [${marks.join('; ')}]` : ''}`);
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      let answer;
      try {
        answer = (await rl.question(`Enable on this machine (comma-separated, all = every catalog route, declared, none) [${defaults.join(', ') || 'none'}]: `)).trim();
      } catch {
        fail('no selection entered; nothing was changed');
      }
      const parsed = parseMcpSelection(answer, { defaults, declared });
      if ('names' in parsed) return parsed.names;
      warn(parsed.error);
    }
  } finally { rl.close(); }
}

export function reportMcpSelection(ws, { machineOverride, promptFollows = false }) {
  const cat = catalog();
  const effective = [...new Set(manifestMcps(ws))].sort();
  const declared = declaredMcpServers(ws);
  say(`MCP selection on this machine: ${effective.length ? effective.join(', ') : '(none)'}`);
  note(machineOverride
    ? `${DOMAIN_LOCAL_FILE} overrides the shared set (domain.json declares: ${declared.join(', ') || 'none'})`
    : `no machine override; domain.json declares: ${declared.join(', ') || 'none'}`);
  // Advisory report only: a corrupt credential store must not fail a
  // selection that has already been written.
  const store = readJson(secretsFile(), {});
  // When the credential prompt runs right after this report, pointing at
  // `gojo add-mcp` would contradict the question being asked.
  const willPrompt = promptFollows && process.stdin.isTTY;
  for (const name of effective) {
    const missing = (cat[name]?.requiredEnv || []).filter((v) => !store[v] && !process.env[v]);
    if (missing.length) note(willPrompt
      ? `missing credentials for ${name}: ${missing.join(', ')} (asked below)`
      : `missing credentials for ${name}: ${missing.join(', ')} (run gojo add-mcp ${name})`);
  }
  note('client registration follows on the next gojo sync or with gojo mcp clients');
  note('previously registered client entries are not removed when the selection narrows');
}

/**
 * First-run prompt (TTY only, before the first sync): the shared domain
 * declares MCP routes and this machine has no local selection yet. Writes the
 * same domain.local.json override as `gojo mcp use`; default enables all.
 */
export async function promptFirstMcpSelection(ws, { interactive = true } = {}) {
  if (!interactive || !process.stdin.isTTY) return false;
  const declared = declaredMcpServers(ws);
  if (!declared.length) return false;
  if (Object.hasOwn(readDomainLocal(ws).mcp || {}, 'servers')) return false;
  const cat = catalog();
  const known = declared.filter((n) => cat[n]);
  if (!known.length) return false;
  say(`This workspace declares ${known.length} MCP connector${known.length === 1 ? '' : 's'}: ${known.join(', ')}`);
  const names = await askMcpSelection(ws, { defaults: known, declared: known });
  setLocalMcpSelection(ws, names);
  reportMcpSelection(ws, { machineOverride: true, promptFollows: true });
  await offerMissingMcpCredentials(ws);
  return true;
}

/**
 * After routes are chosen, offer to fill their missing credentials right away
 * instead of only printing 'run gojo add-mcp <name>'. TTY only: automation
 * keeps the advisory report. Blank skips a variable, input is never echoed,
 * and entered values go to the local credential store (mode 0600), never to
 * domain.json. Returns the number of values stored.
 */
export async function offerMissingMcpCredentials(ws, { interactive = true } = {}) {
  if (!interactive || !process.stdin.isTTY) return 0;
  const cat = catalog(ws);
  const store = readSecrets();
  const wanted = [];
  for (const name of [...new Set(manifestMcps(ws))].sort()) {
    for (const v of cat[name]?.requiredEnv || []) {
      if (!store[v] && !process.env[v]) wanted.push({ name, v });
    }
  }
  if (!wanted.length) return 0;
  say(`Credentials for the selected connectors (blank skips a value; input is hidden):`);
  const entered = {};
  for (const { name, v } of wanted) {
    const value = await promptOptionalSecret(`${name} ${v}`);
    if (value) entered[v] = value;
  }
  const count = Object.keys(entered).length;
  if (count) updateSecrets((current) => { Object.assign(current, entered); });
  note(count
    ? `stored ${count} credential${count === 1 ? '' : 's'} in ${secretsFile()} (mode 0600, outside the workspace)`
    : `no credentials entered; set them later with gojo add-mcp <name>`);
  const remaining = [...new Set(wanted.filter(({ v }) => !entered[v] && !process.env[v]).map(({ name }) => name))];
  // A route you cannot configure yet can be left out instead of half-enabled.
  if (remaining.length) {
    note(`still unconfigured: ${remaining.join(', ')} (configure later with gojo add-mcp <name>)`);
    if (await askYes(`Leave the unconfigured route${remaining.length === 1 ? '' : 's'} out of this workspace for now?`, false)) {
      const keep = [...new Set(manifestMcps(ws))].filter((n) => !remaining.includes(n));
      setLocalMcpSelection(ws, keep);
      note(`this workspace now enables: ${keep.join(', ') || '(none)'} (re-enable later with gojo mcp use <names...>)`);
    }
  }
  return count;
}

export function hostPython() {
  for (const c of winNative ? ['python', 'py'] : ['python3', 'python']) if (hasCmd(c)) return c;
  return fail('python 3 not found on the host (the MCP gateway needs it)');
}

export const fileHash = (file) => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;

/** Install (or refresh) gojo's copy of the engine; the workspace never holds one. */
export function provisionEngine() {
  const dir = gatewayHome();
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, GATEWAY_SCRIPT);
  const wanted = fs.readFileSync(engineSource());
  if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(wanted)) {
    fs.writeFileSync(dest, wanted, { mode: 0o755 });
    tryChmod(dest, 0o755);
  }
  return dest;
}

/** Runtime packages for stdio servers (node/python/dotnet packages live here). */
export function packagesDir() {
  const cands = [cfg('GOJO_MCP_PACKAGES'), path.join(claudeConfigDir(), 'mcp-servers'),
    path.join(os.homedir(), '.claude', 'mcp-servers')].filter(Boolean);
  return cands.find((c) => { try { return fs.statSync(c).isDirectory(); } catch { return false; } }) || null;
}

export const REQUIRE_TOKEN_ENV = 'GOJO_MCP_REQUIRE_TOKEN';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const hostnameOf = (url) => { try { return new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return ''; } };

/**
 * Whether gateway clients must present the Bearer token. On by default;
 * GOJO_MCP_REQUIRE_TOKEN=0|false|no opts out, 1|true|yes keeps it on, an empty
 * value means unset and anything else is an error. A non-loopback gateway is
 * always on. Same rules as the engine, which receives the effective value.
 */
export function gatewayAuth() {
  const raw = cfg(REQUIRE_TOKEN_ENV, '').trim().toLowerCase();
  let required = true;
  let explicit = false;
  let error = null;
  if (['1', 'true', 'yes'].includes(raw)) explicit = true;
  else if (['0', 'false', 'no'].includes(raw)) { explicit = true; required = false; }
  else if (raw) error = `${REQUIRE_TOKEN_ENV} must be one of 1, true, yes, 0, false or no (client auth is on unless it is 0, false or no)`;
  const hosts = [cfg('GOJO_MCP_HOST', '127.0.0.1').toLowerCase().replace(/^\[|\]$/g, ''), hostnameOf(gatewayBase())].filter(Boolean);
  const remote = hosts.some((h) => !LOOPBACK_HOSTS.has(h));
  const forced = remote && !required;
  if (forced) required = true;
  return { required, optOut: !required, explicit, forced, error, value: required ? '1' : '0' };
}

/** gatewayAuth(), failing on an invalid GOJO_MCP_REQUIRE_TOKEN. */
export function effectiveGatewayAuth() {
  const auth = gatewayAuth();
  if (auth.error) fail(auth.error);
  return auth;
}

/** `env` with the effective auth setting, so the engine never re-derives it differently (e.g. from .env). */
export function withGatewayAuthEnv(env) {
  const auth = gatewayAuth();
  const out = { ...env };
  if (auth.error) delete out[REQUIRE_TOKEN_ENV]; // let a stop/status control call still work
  else out[REQUIRE_TOKEN_ENV] = auth.value;
  const tokenFile = cfg('GOJO_MCP_TOKEN_FILE', '');
  if (tokenFile) out.GOJO_MCP_TOKEN_FILE = path.resolve(tokenFile); // the engine and gojo must name the same file
  return out;
}

/**
 * The node running gojo, by a PATH name that survives an upgrade when there is one
 * (Homebrew's bin/node rather than its versioned Cellar path); else process.execPath.
 */
export function stableNodePath() {
  const exe = winNative ? 'node.exe' : 'node';
  try {
    const real = fs.realpathSync(process.execPath);
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, exe);
      try { if (path.isAbsolute(candidate) && fs.realpathSync(candidate) === real) return candidate; } catch { /* not here */ }
    }
  } catch { /* fall through */ }
  return process.execPath;
}

/** Shell word for the command Claude Code runs (a POSIX shell, Git Bash on Windows). */
const helperWord = (value) => (winNative ? `"${posixPath(value).replace(/(["\\$`])/g, '\\$1')}"` : shellQuote(value));

/**
 * The gojo script this installation runs, by a PATH name when one resolves to
 * it (Homebrew's bin/gojo rather than its versioned Cellar path that an upgrade
 * removes); else the script path itself. Windows keeps the script: its PATH
 * holds gojo.cmd, which node cannot run.
 */
export function stableGojoPath() {
  const script = path.join(HERE, 'gojo.mjs');
  if (winNative) return script;
  try {
    const real = fs.realpathSync(script);
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      const candidate = path.join(dir, 'gojo');
      try { if (path.isAbsolute(candidate) && fs.realpathSync(candidate) === real) return candidate; } catch { /* not here */ }
    }
  } catch { /* fall through */ }
  return script;
}

/**
 * Words of a helper command: the generated POSIX single-quoted form (shellQuote,
 * including its '\'' escape) and the Windows double-quoted form (helperWord).
 * Returns null for an unterminated quote.
 */
function splitHelperCommand(command) {
  const s = String(command);
  const words = [];
  let word = null;
  let i = 0;
  const end = () => { if (word !== null) { words.push(word); word = null; } };
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { end(); i++; continue; }
    if (ch === "'") {
      word = word ?? '';
      for (i++; i < s.length && s[i] !== "'"; i++) word += s[i];
      if (i >= s.length) return null;
      i++;
    } else if (ch === '"') {
      word = word ?? '';
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) word += s[++i];
        else word += s[i];
      }
      if (i >= s.length) return null;
      i++;
    } else if (ch === '\\' && i + 1 < s.length) {
      word = (word ?? '') + s[i + 1];
      i += 2;
    } else {
      word = (word ?? '') + ch;
      i++;
    }
  }
  end();
  return words;
}

/**
 * The gojo script a generated headersHelper command runs, or null when the
 * command is not the shape headerHelperCommand() generates. Parses only; never
 * executes the helper.
 */
export function headerHelperGojoScript(command) {
  const args = Array.isArray(command) ? command.filter((a) => typeof a === 'string')
    : typeof command === 'string' ? splitHelperCommand(command) : null;
  if (!args || args.length !== 7) return null;
  const [node, script, ...rest] = args;
  if (!/(^|[\\/])node(\.exe)?$/i.test(node)) return null;
  if (!/(^|[\\/])gojo(?:\.mjs)?$/i.test(script)) return null;
  if (rest[0] !== 'mcp' || rest[1] !== 'token' || rest[2] !== '--header-json' || rest[3] !== '--token-file' || !rest[4]) return null;
  return script;
}

/**
 * The Claude Code `headersHelper` command: prints {"Authorization": "Bearer ..."}
 * read from the one token file named here by absolute path. Claude Code runs it
 * with a scrubbed environment, so nothing may depend on GOJO_* variables.
 */
export function headerHelperCommand(tokenFile = gatewayTokenFile()) {
  return [helperWord(stableNodePath()), helperWord(stableGojoPath()), 'mcp', 'token', '--header-json',
    '--token-file', helperWord(path.resolve(tokenFile))].join(' ');
}

/** Authorization header for gateway requests; empty when auth is off or no token exists yet. */
function gatewayAuthHeaders() {
  if (!gatewayAuth().required) return {};
  const token = gatewayToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Control handle for the one gateway this gojo installation runs: enough to
 * see, reach and stop it. Needs no workspace, environment or catalog, so
 * `gojo mcp down` works even after the workspace was deleted.
 */
export function gatewayControl() {
  // The engine is gojo's own artifact: install/refresh it on any mcp command
  // so status, logs and down also work on a machine that never ran `mcp up`.
  const engine = provisionEngine();
  const dir = gatewayRunDir();
  fs.mkdirSync(gatewayLogDir(), { recursive: true });
  return {
    mode: 'host',
    dir,
    engine,
    engineSha256: fileHash(engine),
    logDir: gatewayLogDir(),
    controlArgs: ['--log-dir', gatewayLogDir(), '--port', String(mcpPort())],
    run: (args, o = {}) => spawnSync(hostPython(), [engine, ...args], {
      encoding: 'utf8', cwd: dir, env: withGatewayAuthEnv(process.env), timeout: 60000, ...o }) };
}

// The gateway gets a scrubbed environment: operating-system basics, gojo's own
// GOJO_MCP_* controls, and the credentials of the routes this workspace selects.
// Nothing else from ~/.gojo.json or the caller's environment reaches it, and no
// second copy of the credentials is persisted (see gatewayCredentials).
// GATEWAY_ENV_ALLOW and routeCredentialNames live in core/credential-names.mjs
// (the console's deny-list builds on them) and are re-exported here.
export { GATEWAY_ENV_ALLOW, routeCredentialNames };

const BUNDLE_PIN_RE = /^[0-9a-f]{64}$/;
const bundlePin = (def) => (typeof def?.sha256 === 'string' ? def.sha256.trim().toLowerCase() : '');

/**
 * The manifest.json of an mcpb route's bundle as the gateway unpacked it
 * (`--bundle-cache <run dir>/bundles`, one directory per sha256). The gateway
 * refuses an unpinned bundle and unpacks one only after its bytes matched the
 * pin, so the pin names the exact manifest it runs. Null when the route has no
 * valid pin or the bundle was never unpacked here. Reads one file; never throws.
 */
export function cachedBundleManifest(route, def) {
  const pin = bundlePin(def);
  if (!BUNDLE_PIN_RE.test(pin)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(gatewayRunDir(), 'bundles', pin, 'manifest.json'), 'utf8'));
    return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
  } catch {
    return null;
  }
}

const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/** engine.py `_bundle_path`: ~, absolute, the catalog's own directory, then GOJO_MCP_BUNDLE_PATH roots. */
function gatewayBundleFile(value, base, searchPath) {
  if (typeof value !== 'string' || !value || value.includes('${')) return null;
  if (value.startsWith('~')) return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : null;
  if (path.isAbsolute(value)) return path.resolve(value);
  const relative = value.startsWith('./') ? value.slice(2) : value;
  const candidate = path.resolve(base, relative);
  if (isFile(candidate)) return candidate;
  for (const root of searchPath.split(path.delimiter)) {
    if (!root) continue;
    const alternate = path.resolve(root, relative);
    if (isFile(alternate)) return alternate;
  }
  return candidate;
}

/**
 * The bundle archive's placement input, read the way `gojo mcp bundle inspect`
 * does (engine.py --inspect-bundle, without unpacking) and accepted only when
 * its sha256 is the pin: { server: { mcp_config }, user_config }. Null on any
 * problem (no file, an engine without `server` in its summary, a mismatch).
 */
// The engine gives a console request 20 s: one inspect gets at most 10 s and all
// the inspects of one reader (one request) 12 s together; past that a bundle is
// bundle_unknown (fails closed), never a 504.
const INSPECT_TIMEOUT_MS = 10000;
const INSPECT_BUDGET_MS = 12000;

function archiveBundleManifest(file, pin, timeout) {
  if (!file || !(timeout > 0) || !isFile(file)) return null;
  try {
    const r = spawnSync(hostPython(), ['-I', engineSource(), '--inspect-bundle', file], {
      encoding: 'utf8', cwd: os.tmpdir(), env: scrubbedGatewayEnv(), timeout: Math.floor(Math.min(timeout, INSPECT_TIMEOUT_MS)),
      windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.status !== 0 || typeof r.stdout !== 'string') return null;
    const summary = JSON.parse(r.stdout);
    if (!summary || summary.sha256 !== pin) return null;
    const server = summary.server;
    if (!server || typeof server !== 'object' || Array.isArray(server)) return null;
    return { server, user_config: summary.user_config && typeof summary.user_config === 'object' ? summary.user_config : {} };
  } catch {
    return null;
  }
}

/**
 * For the console's placement check (credentialNameStatus(cat, { bundleManifest })):
 * (route, def) => the bundle manifest the gateway would run for this
 * workspace's route, or null (bundle_unknown). First the unpacked copy; else
 * (C21: the gateway unpacks a bundle only once its required user_config has
 * values, so a missing credential means no unpacked copy) the route's .mcpb
 * file, found as the gateway finds it and pin-checked, within the reader's
 * inspect budget (make one reader per request). Every answer is kept for the
 * reader's lifetime, a miss too, so a second pass (the console's check inside
 * the store lock) never runs python for a bundle the first pass already tried;
 * once the budget is spent a new lookup is null without any read. Never throws.
 */
export function bundleManifestReader(ws = workspaceDir()) {
  const found = new Map(); // pin -> manifest: a pinned manifest is the same whichever route found it
  const missed = new Set(); // `${route}\0${pin}`: this route's lookup failed
  const deadline = Date.now() + INSPECT_BUDGET_MS;
  let where; // { sources, aliases, searchPath } or null
  const locate = (route, def) => {
    if (where === undefined) {
      try {
        const { sources, aliases } = resolveCatalog(ws);
        const envDir = activeProfileDir(ws);
        where = { sources, aliases, searchPath: bundleSearchPath(envDir, bundleCacheRoot(stateDir(), ws, envDir)) };
      } catch {
        where = null;
      }
    }
    if (!where) return null;
    const alias = where.aliases.find((a) => a.to === route);
    const source = alias ? where.sources.find((s) => s.file === alias.file)
      : [...where.sources].reverse().find((s) => Object.hasOwn(s.servers || {}, route));
    const original = alias ? alias.from : route;
    const own = source?.servers?.[original];
    if (!own || JSON.stringify(own) !== JSON.stringify(def)) return null; // not the definition the caller holds
    return gatewayBundleFile(own.mcpb, path.dirname(source.file), where.searchPath);
  };
  return (route, def) => {
    let key = null;
    try {
      const pin = bundlePin(def);
      if (!BUNDLE_PIN_RE.test(pin)) return null;
      if (found.has(pin)) return found.get(pin);
      key = `${route}\0${pin}`;
      if (missed.has(key) || deadline - Date.now() <= 0) { missed.add(key); return null; }
      const manifest = cachedBundleManifest(route, def) || archiveBundleManifest(locate(route, def), pin, deadline - Date.now());
      if (manifest) found.set(pin, manifest);
      else missed.add(key); // per route: another route's file may still hold this pin
      return manifest;
    } catch {
      if (key) missed.add(key);
      return null;
    }
  };
}

export function scrubbedGatewayEnv(source = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (GATEWAY_ENV_ALLOW.has(k) || k.startsWith('LC_') || k.startsWith('GOJO_MCP_')) env[k] = v;
  }
  return env;
}

/** Values for the selected routes: ~/.gojo.json first, then the caller's environment. */
export function gatewayCredentials(names, cat) {
  const store = readSecrets();
  const need = routeCredentialNames(names, cat);
  const required = new Set(neededVars(names, cat));
  const values = {};
  for (const v of need) {
    if (store[v]) values[v] = store[v];
    else if (process.env[v]) values[v] = process.env[v];
  }
  const missing = need.filter((v) => required.has(v) && values[v] === undefined);
  return { values, missing };
}

export const engineSupports = (() => {
  let text = null;
  return (flag) => {
    if (text === null) { try { text = fs.readFileSync(engineSource(), 'utf8'); } catch { text = ''; } }
    return text.includes(`"${flag}"`);
  };
})();

/**
 * The profile segment of this workspace's route URLs (the engine's
 * --profile-name): its declared profile name, or null when the engine cannot
 * serve profile URLs or the name does not fit one (over 64 characters); routes
 * then stay at /mcp/<name>.
 */
export function gatewayProfile(ws = workspaceDir()) {
  if (!engineSupports('--profile-name')) return null;
  const name = activeProfileName(ws);
  return typeof name === 'string' && PROFILE_SEGMENT_RE.test(name) ? name : null;
}

/** The one warning for a profile name too long for a URL segment (fixed text: the name is never repeated). */
export const LONG_PROFILE_TEXT = 'profile name is longer than 64 characters; MCP clients use /mcp/<name> instead of a profile address';
/** True when the engine serves profile URLs but this workspace's profile name is over 64 characters. */
export function profileNameTooLong(ws = workspaceDir()) {
  if (!engineSupports('--profile-name')) return false;
  const name = activeProfileName(ws);
  return typeof name === 'string' && name.length > 64 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name);
}
let longProfileWarned = false;
/** Show LONG_PROFILE_TEXT once per command (through `emit`, default warn) when it applies. */
function warnLongProfile(ws, emit = (_level, text) => warn(text)) {
  if (longProfileWarned || gatewayProfile(ws) || !profileNameTooLong(ws)) return;
  longProfileWarned = true;
  emit('warn', LONG_PROFILE_TEXT);
}

/** Homebrew Node 24 installs, in the order the gateway would prefer them. */
export const MAC_NODE24_CANDIDATES = ['/opt/homebrew/opt/node@24/bin/node', '/usr/local/opt/node@24/bin/node'];

/**
 * The first candidate that actually runs and reports Node 24:
 * `{ file, broken }`. `broken` names the candidates that exist but cannot
 * start, so the caller can say why. Handing the gateway a path that exists but
 * crashes is worse than picking nothing: there an explicit GOJO_MCP_NODE is
 * authoritative, so every route with a Node range fails with `0.0.0` instead
 * of falling back to the Node on PATH. A Homebrew node@N left behind by a
 * formula upgrade is exactly that case.
 */
export function workingNode24(candidates = MAC_NODE24_CANDIDATES, { run = spawnSync } = {}) {
  const broken = [];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const r = run(file, ['--version'], { encoding: 'utf8', timeout: 10000 });
    const text = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (!r.error && r.status === 0 && /^v24\./.test(text)) return { file, broken };
    broken.push(`${file} (${text.split('\n')[0] || r.error?.message || `exit ${r.status}`})`);
  }
  return { file: null, broken };
}

/** Where a running gateway serves artifacts: this page lists the workspaces, each has its own folder below it. */
export const ARTIFACTS_URL_PATH = '/artifacts/';
export const gatewayArtifactsUrl = (name = null) => `${gatewayBase()}${ARTIFACTS_URL_PATH}${name ? `${name}/` : ''}`;

/** Where a gateway serves an organization's shared artifacts clone: its folder list, or one folder. */
export const organizationArtifactsUrl = (organization, folder = null) =>
  `${gatewayBase()}/profile/${organization}/artifacts/${folder ? `${folder}/` : ''}`;

/** Whether a running gateway can serve every workspace's artifacts (an older one mounts a single folder). */
export const servesArtifactsMap = (info) => info?.features?.artifacts_map === true;

/** The address of this workspace's artifacts: its own page, or the shared one (no folder here, or an older gateway). */
export function workspaceArtifactsUrl(ws, info = null) {
  return gatewayArtifactsUrl(info && !servesArtifactsMap(info) ? null : artifactsWorkspaceName(ws));
}

/** Whether a full gateway should serve artifacts: yes, unless this machine turned them off. */
export const wantedArtifacts = () => artifactsPreference() !== 'disabled';

/**
 * Whether artifacts alone keep a gateway running (no MCP route selected): only
 * after `gojo artifacts up` chose it explicitly, and while some workspace has a
 * folder. A fresh workspace always has an (empty) artifacts folder, so the
 * default must not start a gateway on every sync.
 */
export const artifactsOnlyWanted = (ws = workspaceDir()) => artifactsPreference() === 'enabled' && servableArtifacts(ws).length > 0;

/** One line on this workspace's artifacts: folder, this machine's choice, live state. */
export function artifactsStatusText(ws, { running, info }) {
  const dir = artifactsServeDir(ws);
  if (artifactsPreference() === 'disabled') return `off on this machine (gojo artifacts up serves every workspace's folder at ${gatewayArtifactsUrl()})`;
  if (!dir) {
    const others = servableArtifacts(ws).length;
    return `no artifacts folder in this workspace (gojo artifacts set <git-url>, then gojo sync)${others ? `; ${others} other workspace${others === 1 ? ' has' : 's have'} one: ${gatewayArtifactsUrl()}` : ''}`;
  }
  const rel = `${path.relative(ws, dir) || '.'}/`;
  const url = workspaceArtifactsUrl(ws, running ? info : null);
  if (running && info?.artifacts && !servesArtifactsMap(info)) return `one workspace's folder is served at ${url}; gojo mcp restart serves every workspace's`;
  if (running && info?.artifacts) return `served at ${url} (read-only, ${rel}; gojo artifacts open signs a browser in)`;
  if (running && info) return `not mounted on the running gateway (gojo artifacts up mounts ${rel} without a restart)`;
  return `served at ${url} while the gateway runs (read-only, ${rel}; gojo artifacts up or gojo mcp up starts it)`;
}

/**
 * Open a URL in the user's browser (open, xdg-open, or start on Windows); true
 * when the opener ran. The URL is an argument, never a shell word, and is
 * never printed here (callers print a clean address).
 */
export function openInBrowser(url) {
  const opener = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  const r = spawnSync(opener[0], [...opener.slice(1), url], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

/** Where the console is (the gateway's own address) and whether it is on. */
export const gatewayConsoleUrl = () => `${gatewayBase().replace(/\/+$/, '')}/`;
export function consoleStatusText({ running, info, auth }) {
  const url = gatewayConsoleUrl();
  if (auth && !auth.required) return `off (client auth is off, ${REQUIRE_TOKEN_ENV}=0: the console needs a signed-in browser)`;
  if (!running) return `${url} while the gateway runs (gojo mcp up or gojo artifacts up, then gojo console open)`;
  if (info?.console) return `${url} (gojo console open signs a browser in)`;
  if (info?.features && info.features.console === false) return 'off on the running gateway (no console bundle, or GOJO_MCP_CONSOLE=0; gojo mcp logs says which)';
  if (info) return 'the running gateway predates the console; gojo mcp restart adds it';
  return url;
}

// ── console launch ─────────────────────────────────────────────────────────
// The engine serves the console's static bundle from memory (read once at
// startup from --console-dir) and runs `gojo console api <op>` for data and
// writes. That bridge must not inherit the gateway's environment (it holds
// route credentials), so gojo hands it an explicit, non-secret one.
export const CONSOLE_BRIDGE_API = 1;
export const consoleDir = () => path.join(HERE, 'mcp', 'console');

// Names the bridge needs to find gojo's state, the registry, the client
// configs and the gateway, plus what `gojo sync --no-mcp` needs to reach Git
// remotes (proxies, CA bundles, the SSH agent socket). Never a credential.
export const CONSOLE_BRIDGE_ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TZ',
  'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'SSH_AUTH_SOCK', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL',
  'GOJO_STATE_DIR', 'GOJO_CONFIG_HOME', 'GOJO_SECRETS_FILE', 'GOJO_WORKSPACE_HOME',
  'GOJO_MCP_PORT', 'GOJO_MCP_GATEWAY', 'GOJO_MCP_HOST', 'GOJO_MCP_TOKEN_FILE', 'GOJO_MCP_REQUIRE_TOKEN',
  'GOJO_MCP_CLAUDE_CODE_URLS', 'GOJO_MCP_SYNC_CLIENTS', 'GOJO_MCP_PACKAGES', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']);

export function consoleBridgeEnv(source = process.env) {
  // Belt and braces: a value equal to a stored credential never travels, whatever its name.
  let secrets = new Set();
  try { secrets = new Set(Object.values(readSecrets()).filter((v) => typeof v === 'string' && v.length >= 8)); } catch { /* unreadable store */ }
  const env = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v !== 'string' || secrets.has(v)) continue;
    if (CONSOLE_BRIDGE_ENV_ALLOW.has(k) || k.startsWith('LC_')) env[k] = v;
  }
  const out = withGatewayAuthEnv(env); // the effective auth setting and an absolute token-file path
  // Paths gojo resolves relative to the caller's directory must be absolute: the bridge runs in the
  // state dir (consoleBridgeSpec sends it as cwd), not where gojo mcp up was run.
  for (const k of ['GOJO_STATE_DIR', 'GOJO_CONFIG_HOME', 'GOJO_SECRETS_FILE', 'GOJO_WORKSPACE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    if (out[k]) out[k] = path.resolve(out[k]);
  }
  out.GIT_TERMINAL_PROMPT = '0'; // a headless job must fail, never wait for a password
  return out;
}

/** The bridge spec (written to consoleBridgeFile()): how the engine runs `gojo console api <op>` (fixed argv, explicit env). */
export function consoleBridgeSpec() {
  // version is shown by the console (session gateway.version); the engine rejects
  // the whole spec for an odd string, so send only one it accepts.
  const version = /^[0-9A-Za-z.+-]{1,64}$/.test(String(VERSION)) ? String(VERSION) : undefined;
  // cwd: the engine runs the bridge there (its own directory when absent or missing).
  return {
    argv: [stableNodePath(), stableGojoPath()], env: consoleBridgeEnv(), api: CONSOLE_BRIDGE_API,
    cwd: path.resolve(stateDir()), ...(version ? { version } : {}),
  };
}

/** Launch flags for the console; each only when the installed engine knows it. */
export function consoleLaunchArgs() {
  const args = [];
  if (engineSupports('--console-dir')) args.push('--console-dir', consoleDir());
  // The spec's env can hold a proxy URL with user:pass: a file (0600, written by
  // launchGateway) keeps it out of the engine's argv, which ps shows to everyone.
  // Never --console-bridge-json: an engine without the file flag runs without a bridge.
  if (engineSupports('--console-bridge-file')) args.push('--console-bridge-file', consoleBridgeFile());
  // Where every workspace's docs are, for the Docs view: the artifacts map file, passed on
  // its own because the view stays when this machine turns artifacts off.
  if (engineSupports('--docs-map')) args.push('--docs-map', artifactsMapFile());
  return args;
}

/** Where the engine reads the bridge spec from (rewritten on every launch). */
export const consoleBridgeFile = () => path.join(gatewayHome(), 'console-bridge.json');

/** Write the bridge spec for a launch that passes --console-bridge-file: owner-only, temp file then rename. */
export function writeConsoleBridgeFile(serveArgs) {
  const i = serveArgs.indexOf('--console-bridge-file');
  if (i < 0 || !serveArgs[i + 1]) return;
  writeFileAtomic(serveArgs[i + 1], `${JSON.stringify(consoleBridgeSpec())}\n`, { mode: 0o600 });
}

/** The gateway with its catalogs, credentials and expected identity. */
export function mcpTarget(ws = workspaceDir()) {
  const auth = effectiveGatewayAuth();
  const control = gatewayControl();
  const { engine, dir } = control;
  const envPath = path.join(dir, '.env');
  const cat = catalog(ws);
  const names = [...new Set(manifestMcps(ws))].sort();
  const creds = gatewayCredentials(names, cat);
  const env = withGatewayAuthEnv({ ...scrubbedGatewayEnv(), ...creds.values });
  // Kafka's Mac native addon is built for Node 24. The gateway accepts a
  // per-route runtime override, so other host tools can keep a newer Node.
  if (!env.GOJO_MCP_NODE && process.platform === 'darwin') {
    const { file, broken } = workingNode24();
    if (file) env.GOJO_MCP_NODE = file;
    else if (broken.length) warn(`Homebrew node@24 does not run here (${broken.join('; ')}); leaving the Node choice to the gateway`);
  }
  const pkgs = packagesDir();
  if (pkgs) env.GOJO_MCP_PACKAGES = pkgs;
  env.GOJO_MCP_BUNDLE_PATH = bundleSearchPath(activeProfileDir(ws), bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)));
  const catalogs = catalogFiles(ws);
  if (!catalogs.length) fail(`environment '${activeProfileName(ws)}' has no mcp-catalog.json`);
  const aliases = catalogAliases(ws);
  // The profile this gateway serves (0.39: routes at /profile/<profile>/mcp/<name>)
  // and its directory (R-e). In baseArgs, so --describe and --serve fold both into
  // the same fingerprint: a gateway serving another profile, or a same-name
  // profile from another directory, is restarted even with equal routes. The
  // engine refuses a directory that does not exist, so a missing one is left out.
  const profile = gatewayProfile(ws);
  const profileDir = profile && engineSupports('--profile-dir') ? activeProfileDir(ws) : null;
  const profileArgs = profile ? ['--profile-name', profile,
    ...(profileDir && fs.statSync(profileDir, { throwIfNoEntry: false })?.isDirectory() ? ['--profile-dir', profileDir] : [])] : [];
  const baseArgs = [...catalogs.flatMap((c) => ['--catalog', c]),
    ...aliases.flatMap((a) => ['--route-alias', `${a.file}:${a.from}=${a.to}`]), ...control.controlArgs,
    '--bundle-cache', path.join(dir, 'bundles'), ...profileArgs];
  if (pkgs) baseArgs.push('--package-dir', pkgs);
  env.PYTHONDONTWRITEBYTECODE = '1'; // hooks imports must not write __pycache__ into a locked environment
  // Launch contract: serve only the routes this workspace selects, from the
  // scrubbed environment, without reading any dotenv file. An engine without
  // these flags gets the legacy .env, rewritten with only the active set.
  const routeArgs = engineSupports('--routes') && names.length ? ['--routes', ...names] : [];
  const noEnvFile = engineSupports('--no-env-file');
  // The gateway serves the combined manifest gojo writes (already redacted) at
  // /manifest.json; it only reads the file, never builds it.
  const manifestArgs = engineSupports('--manifest') ? ['--manifest', mcpManifestFile()] : [];
  // The same gateway also serves every workspace's artifacts folder read-only at
  // /artifacts/<workspace>/ (unless this machine turned artifacts off) and the
  // console at /. The engine gets the file that lists them, not the folders:
  // which workspace started the gateway makes no difference.
  const artifactsArgs = engineSupports('--artifacts-map') && wantedArtifacts() ? ['--artifacts-map', artifactsMapFile()] : [];
  const serveArgs = [...baseArgs, ...routeArgs, ...(noEnvFile ? ['--no-env-file'] : []), ...manifestArgs, ...artifactsArgs, ...consoleLaunchArgs()];
  // Control and describe calls are short-lived; they see the same scrubbed
  // environment, and a describe sees only the credentials of the routes it
  // describes (whether a required value is present decides "unavailable").
  const controlEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !Object.hasOwn(creds.values, k)));
  const run = (args, o = {}) => spawnSync(hostPython(), [engine, ...args], {
    encoding: 'utf8', cwd: dir, env: controlEnv, timeout: 120000, ...o });
  const described = new Map();
  return {
    ...control,
    catalog: catalogs[0],
    catalogs,
    profile,
    profileDir: activeProfileDir(ws),
    envPath,
    env,
    auth,
    names,
    credentials: creds,
    legacyEnvFile: !noEnvFile,
    packages: pkgs,
    baseArgs,
    serveArgs,
    run,
    /**
     * What the engine would serve on this machine (routes, unavailable, bundles).
     * Default: the selected routes, as served; {all: true}: the whole catalog.
     */
    describe({ all = false } = {}) {
      const key = all ? 'all' : 'served';
      if (described.has(key)) return described.get(key);
      const shown = all ? Object.keys(cat) : names;
      const r = run(['--describe', ...baseArgs, ...(all ? [] : routeArgs)],
        { env: { ...controlEnv, ...(all ? gatewayCredentials(shown, cat).values : creds.values) } });
      if (r.status !== 0) fail((r.stderr || r.stdout || 'gateway catalog check failed').trim().replace(/^gojo-mcp: /, ''));
      described.set(key, JSON.parse(r.stdout));
      return described.get(key);
    },
    get fingerprint() { return this.describe().fingerprint; } };
}

/** Salted digest of the credential set a gateway was started with (no values persisted). */
export const credentialStateFile = () => path.join(gatewayRunDir(), 'credentials.state');

export function credentialDigest(values, salt) {
  const h = crypto.createHash('sha256').update(salt);
  for (const k of Object.keys(values).sort()) h.update(`${k}\0${values[k]}\0`);
  return h.digest('hex');
}

export function credentialsChanged(values) {
  const state = readJson(credentialStateFile(), null);
  return !state?.salt || state.digest !== credentialDigest(values, state.salt);
}

export function recordCredentials(values) {
  const salt = crypto.randomBytes(16).toString('hex');
  writeJson(credentialStateFile(), { salt, digest: credentialDigest(values, salt) }, false, { mode: 0o600 });
}

/** Remove gateway credential copies gojo itself wrote (legacy .env, launch digest). */
export function removeGatewayCredentialFiles() {
  for (const f of [path.join(gatewayRunDir(), '.env'), credentialStateFile()]) fs.rmSync(f, { force: true });
}

export const gwRunning = (t) => (t.run(['--status', ...t.controlArgs]).stdout || '').trim() === 'running';

export function nodeMajor(t) {
  const r = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  return { major: Number(String(r.stdout || '').trim().split('.')[0] || 0),
    version: String(r.stdout || '').trim() || 'not found' };
}

export function ensureNodeRuntime() {
  const cur = nodeMajor();
  if (cur.major < 20) warn(`Node ${cur.version} is too old for several stdio MCP packages; install Node 20+ (22 LTS recommended)`);
  return cur;
}

/** One HTTP call to the gateway. */
// A restarted gateway leaves fetch's pooled keep-alive socket dead; the first
// reuse fails with ECONNRESET before the request reaches the new process.
export const STALE_SOCKET = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);

export async function gwRequest(t, method, urlPath, body, seconds = 30, extra = {}, retry = true) {
  const url = `${gatewayBase()}${urlPath}`;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...gatewayAuthHeaders(), ...extra };
  try {
    const signal = AbortSignal.timeout(seconds * 1000);
    const res = await fetch(url, { method, headers, body, signal });
    let text;
    if ((res.headers.get('content-type') || '').includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const chunks = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value, { stream: true }));
          if (parseRpc(chunks.join(''))) break; // do not wait for SSE EOF
        }
      } finally { await reader.cancel().catch(() => {}); }
      text = chunks.join('');
    } else {
      text = await res.text();
    }
    return { status: res.status, headers: Object.fromEntries(res.headers), text };
  } catch (e) {
    if (retry && STALE_SOCKET.has(e.cause?.code)) return gwRequest(t, method, urlPath, body, seconds, extra, false);
    return { status: 0, headers: {}, text: '', error: e.message };
  }
}

export function parseRpc(text) {
  const candidates = [];
  const t = text.trim();
  if (t.startsWith('{')) { try { candidates.push(JSON.parse(t)); } catch { /* partial JSON */ } }
  for (const line of t.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    try { candidates.push(JSON.parse(line.slice(5).trim())); } catch { /* partial event */ }
  }
  // initialize is the only JSON-RPC request this probe sends.
  return candidates.find((m) => m && m.id === 1 && (m.result || m.error)) || null;
}

export async function gwInfo(t, seconds = 10) {
  const r = await gwRequest(t, 'GET', '/', undefined, seconds);
  try { return JSON.parse(r.text); } catch { return null; }
}

/** True when the running gateway is this engine serving exactly these catalogs. */
export const sameGateway = (info, t) => Boolean(info && info.fingerprint === t.fingerprint && info.engine_sha256 === t.engineSha256);

/**
 * The first 12 characters of a running gateway's fingerprint, for a message:
 * shown only when they are lowercase hex (what gojo's engine reports), else
 * "unknown", so whatever answers on the port cannot put its own text or
 * terminal escapes into gojo's output.
 */
export function shortFingerprint(value) {
  const head = typeof value === 'string' ? value.slice(0, 12) : '';
  return /^[0-9a-f]{12}$/.test(head) ? head : 'unknown';
}

/**
 * A gateway started for artifacts (and the console) alone, with no MCP route:
 * features.mcp_routes is 0, or (an engine without `features`) it serves no
 * route and has no catalog fingerprint.
 */
export function artifactsOnlyGateway(info) {
  if (!info) return false;
  if (info.features && typeof info.features.mcp_routes === 'number') return info.features.mcp_routes === 0;
  return Array.isArray(info.servers) && !info.servers.length && !info.fingerprint;
}

/**
 * POST to a /__control/* endpoint. These accept only the Bearer token, even
 * when client auth is off (like /__shutdown), so it is always sent.
 * Returns { status, json, restartNeeded } - restartNeeded for an engine that
 * predates the endpoint (404/405).
 */
export async function gwControl(urlPath, payload, seconds = 10) {
  const token = gatewayToken();
  const r = await gwRequest(null, 'POST', urlPath, JSON.stringify(payload ?? {}), seconds,
    token ? { Authorization: `Bearer ${token}` } : {});
  let json = null;
  try { json = JSON.parse(r.text); } catch { /* not JSON */ }
  return { status: r.status, json, error: r.error, noToken: !token, restartNeeded: r.status === 404 || r.status === 405 };
}

/** Whether the bundled engine can mount or unmount artifacts at runtime. */
export const runtimeArtifactsControl = () => engineSupports('--no-mcp-routes');

/**
 * Mount every workspace's artifacts on the running gateway (on: false
 * unmounts) without a restart. `info` is its health document: a gateway from
 * before the workspace map gets this workspace's folder alone, as it did then.
 * Returns { ok, mounted, restartNeeded, message }.
 */
export async function gwSetArtifacts(on, { ws = workspaceDir(), info = null } = {}) {
  let body = { enabled: false };
  if (on && servesArtifactsMap(info)) body = { enabled: true, map: writeArtifactsMap(ws) };
  else if (on) {
    const dir = artifactsServeDir(ws);
    if (!dir) return { ok: false, mounted: false, restartNeeded: true, message: "the running gateway serves one workspace's folder and this workspace has none; gojo mcp restart serves every workspace's" };
    body = { enabled: true, dir: path.resolve(dir) };
  }
  const r = await gwControl('/__control/artifacts', body);
  if (r.status === 200) return { ok: true, mounted: Boolean(r.json?.artifacts), restartNeeded: false, message: '' };
  if (r.restartNeeded) return { ok: false, mounted: false, restartNeeded: true, message: 'the running gateway predates runtime artifacts control; gojo mcp restart applies it' };
  const why = r.json?.error?.message || r.error || `HTTP ${r.status}`;
  return { ok: false, mounted: false, restartNeeded: false,
    message: r.noToken ? `no usable gateway token at ${gatewayTokenFile()} (${why})` : `the gateway refused the artifacts change: ${why}` };
}

/**
 * Make a running gateway's /artifacts match this machine's choice: every
 * workspace's folder, or nothing when artifacts are off. A workspace without a
 * folder never takes the others down. Warns at most once, never fails.
 */
export async function reconcileArtifacts(ws, live) {
  if (!live || !runtimeArtifactsControl()) return null;
  const wanted = wantedArtifacts();
  if (!wanted && !live.artifacts) return null;
  const r = await gwSetArtifacts(wanted, { ws, info: live });
  if (!r.ok) warn(`artifacts: ${r.message}`);
  return r;
}

export const gwRoutes = async (t) => (await gwInfo(t))?.servers || null;

/** MCP initialize handshake: proves the route, its upstream and credentials work. */
export async function checkRoute(t, name, { profile = t.profile } = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gojo', version: '1' } } });
  // The address clients use: /profile/<profile>/mcp/<name>, so a gateway serving
  // another profile fails the check with its refusal, as the clients would; or
  // /mcp/<name> (never the deprecated alias, which is off for reserved names).
  const r = await gwRequest(t, 'POST', gatewayRoutePath(encodeURIComponent(name), profile || null), body, 90);
  const rpc = parseRpc(r.text);
  // Do not DELETE the session: for stdio routes that kills the upstream
  // process and defeats the gateway's warm pool. Its idle reaper owns cleanup.
  if (r.status === 200 && rpc && rpc.result) return { ok: true, detail: (rpc.result.serverInfo || {}).name || 'ok' };
  // The gateway's own refusals (profile, unavailable route) carry id null.
  let refusal = null;
  try { const m = JSON.parse(r.text); if (typeof m?.error?.message === 'string') refusal = m.error.message; } catch { /* not JSON */ }
  return { ok: false, detail: (rpc && rpc.error && rpc.error.message) || refusal || r.error || `HTTP ${r.status}` };
}

/**
 * Credentials reach the gateway through its launch environment only. For an
 * engine that still reads a dotenv file, that file is rewritten (0600) with
 * exactly the active set; otherwise any legacy copy is deleted.
 */
export function prepareGatewayCredentials(t) {
  const { values, missing } = t.credentials;
  if (t.legacyEnvFile) {
    const text = Object.keys(values).sort().map((k) => `${k}=${JSON.stringify(String(values[k]))}`).join('\n');
    writeFileAtomic(t.envPath, text ? `${text}\n` : '', { mode: 0o600 });
  } else {
    fs.rmSync(t.envPath, { force: true });
  }
  if (missing.length) warn(`no value for ${missing.join(', ')} (gojo add-mcp <name>, or gojo mcp import)`);
  return { missing, changed: credentialsChanged(values) };
}

/** True when a plain stdio route still launches from the packages dir (mcp-servers/...). */
export const needsPackages = (cat) => Object.values(cat).some((d) => !d.mcpb && !d.url &&
  (d.command || []).some((a) => /^(\.\/)?mcp-servers[\\/]/.test(String(a))));

export function packagesState(t) {
  return { ok: Boolean(t.packages), target: t.packages };
}

/** Package status for the routes this workspace selects, not the whole catalog. */
export function selectedPackagesLine(names, cat, packages) {
  const needs = names.map((name) => cat[name]).filter(Boolean).some((d) => !d.mcpb && !d.url &&
    (d.command || []).some((a) => /^(\.\/)?mcp-servers[\\/]/.test(String(a))));
  if (!needs) return names.length ? 'not needed (no selected route uses mcp-servers)' : 'not needed (0 selected routes)';
  return packages ? packages : 'MISSING (set GOJO_MCP_PACKAGES) - stdio routes may fail';
}

export function repairPackages(t, cat = catalog()) {
  const st = packagesState(t);
  if (!st.ok && needsPackages(cat)) warn(`no MCP runtime packages directory found (set GOJO_MCP_PACKAGES); stdio routes that need one will fail`);
  return st;
}

/** OS pid listening on the gateway port (works without a pidfile). */
export function listenerPid() {
  if (winNative) {
    const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    const line = (r.stdout || '').split(/\r?\n/).find((l) => new RegExp(`:${mcpPort()}\\s.*LISTENING`).test(l));
    return line ? Number(line.trim().split(/\s+/).pop()) || null : null;
  }
  const r = spawnSync('lsof', ['-nP', `-iTCP:${mcpPort()}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return Number((r.stdout || '').trim().split(/\s+/)[0]) || null;
}

/** Only ever kill a process that really is this gateway engine. */
export function pidIsGateway(pid) {
  if (!pid) return false;
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  const cmd = (r.stdout || '').trim();
  // engine.py (bundled copy), gojo-mcp-gateway (packaged), custom-mcps.py (pre-engine gateway)
  const known = [GATEWAY_SCRIPT, 'gojo-mcp-gateway', 'gojo_mcp_gateway', 'custom-mcps.py'].some((n) => cmd.includes(n));
  return known && (cmd.includes(gatewayHome()) || cmd.includes('--catalog') || cmd.includes('--serve') || cmd.includes('custom-mcps.py'));
}

// Register only routes selected by this workspace. Configuring clients never launches the gateway.
export async function syncClients(ws, { nestedTrust = false, clients = CLIENT_IDS } = {}) {
  return (await syncClientsDetailed(ws, { nestedTrust, clients, capture: false })).ok;
}

/**
 * Client registration, per client: each client in `clients` gets the selected
 * routes its intent enables (domain.local.json mcp.clients denylist, see
 * client-state.mjs) and loses gojo's own entries for the ones it disables; a
 * hand-made entry with the same name is kept and reported. Returns
 * { ok, lines }. With capture (the default here, for the console bridge) the
 * engine's report and gojo's own notes go into `lines` and nothing is printed
 * on stdout; syncClients() prints them as before.
 */
export async function syncClientsDetailed(ws, { nestedTrust = false, clients = CLIENT_IDS, capture = true } = {}) {
  const lines = [];
  const emit = (level, text) => {
    if (capture) lines.push(level === 'warn' ? `warning: ${text}` : text);
    else if (level === 'warn') warn(text);
    else note(text);
  };
  const wanted = CLIENT_IDS.filter((id) => clients.includes(id));
  if (['0', 'false', 'no'].includes(cfg('GOJO_MCP_SYNC_CLIENTS', '1').toLowerCase())) {
    emit('note', 'client configs: not synced (GOJO_MCP_SYNC_CLIENTS=0)');
    return { ok: true, lines };
  }
  const plan = clientPlan(ws);
  const selected = plan.selected;
  // The combined manifest describes what this workspace would serve; refresh it
  // on every registration pass, even when no client config needs to change.
  writeMcpManifest(ws, () => mcpTarget(ws));
  if (!selected.length) { emit('note', 'client configs: no MCPs declared by the workspace'); return { ok: true, lines }; }
  const available = catalog(ws);
  const names = selected.filter((name) => Object.hasOwn(available, name) && !available[name]?.profile);
  const skipped = selected.filter((name) => !names.includes(name));
  if (skipped.length) emit('warn', `not configured (missing or disabled in environment): ${skipped.join(', ')}`);
  if (!names.length) return { ok: false, lines };

  if (nestedTrust) assertWorkspaceStillTrusted(ws);
  else await gateWorkspaceTrust(ws);
  // For Git workspaces, keep new machine-local Claude Code settings out of Git.
  // A tracked .mcp.json is user-managed; still configure the other clients.
  const git = (...args) => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
  let skipCode = false;
  if (wanted.includes('claude-code') && fs.existsSync(path.join(ws, '.git'))) {
    if (git('ls-files', '--error-unmatch', '--', '.mcp.json').status === 0) {
      skipCode = true;
      emit('warn', 'Claude Code: tracked .mcp.json left untouched');
    } else if (git('check-ignore', '-q', '--', '.mcp.json').status !== 0) {
      const exclude = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
      if (exclude.status !== 0) fail('cannot locate Git exclude file for .mcp.json');
      fs.mkdirSync(path.dirname(exclude.stdout.trim()), { recursive: true });
      ensureIgnoreRules(exclude.stdout.trim(), ['/.mcp.json']);
    }
  }
  const auth = effectiveGatewayAuth();
  // With auth on, Claude Code gets a headersHelper naming the token file by absolute
  // path (never a literal token); Cursor and Desktop keep their 0600 literal entries
  // and Codex its bearer_token_env_var. The engine creates the token file if absent.
  const authArgs = auth.required ? ['--token-file', gatewayTokenFile(), '--client-header-helper', headerHelperCommand()] : [];
  // Claude Code's URL form: /profile/<profile>/mcp/<name> like every client, or
  // /mcp/<name> or the deprecated /<name> alias (GOJO_MCP_CLAUDE_CODE_URLS=mcp|legacy).
  // The engine recognizes every form as its own and moves entries between them.
  let style = engineSupports('--client-code-urls') ? claudeCodeUrlStyle() : null;
  // Every client gets the profile form, unless the gateway running now predates
  // profile URLs (its health has no `profile` key): it would refuse them, so the
  // clients keep /mcp/<name> until gojo mcp up restarts it and syncs again.
  let profile = gatewayProfile(ws);
  warnLongProfile(ws, emit);
  if (profile) {
    const live = await gwInfo(null, 5);
    if (live && typeof live === 'object' && live.engine === 'gojo-mcp' && !Object.hasOwn(live, 'profile')) {
      profile = null;
      emit('note', 'the running gateway predates profile URLs; clients keep /mcp/<name> until gojo mcp up restarts it');
    }
  }
  if (style === 'profile' && !profile) style = 'mcp';
  const urlArgs = [...(profile ? ['--profile-name', profile] : []), ...(style ? ['--client-code-urls', style] : [])];
  const touched = wanted.filter((id) => !(id === 'claude-code' && skipCode));
  let clientArgs;
  if (engineSupports('--client-enable')) {
    // Per client: exactly the routes it enables, and gojo's entries removed for
    // the ones it disables. The engine touches only the clients named here.
    if (!touched.length) return { ok: !skipCode && !skipped.length, lines };
    clientArgs = touched.flatMap((id) => {
      const enable = plan.clients[id].enabled.filter((n) => names.includes(n));
      const disable = plan.clients[id].disabled;
      return ['--client-enable', `${id}=${enable.join(',')}`, ...(disable.length ? ['--client-disable', `${id}=${disable.join(',')}`] : [])];
    });
  } else {
    // An engine without per-client flags registers every route in every client.
    if (CLIENT_IDS.some((id) => plan.clients[id].disabled.length)) emit('warn', 'this gojo engine cannot apply per-client MCP choices (gojo mcp disable); every client gets every selected route');
    clientArgs = ['--client-routes', ...names];
  }
  const argv = ['-I', engineSource(), '--client-workspace', ws, '--client-base-url', gatewayBase(), ...authArgs,
    ...(skipCode ? ['--skip-code-client'] : []), ...urlArgs, ...clientArgs];
  const env = withGatewayAuthEnv(process.env);
  const r = capture
    ? spawnSync(hostPython(), argv, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 })
    : spawnSync(hostPython(), argv, { stdio: 'inherit', env });
  if (capture) {
    for (const text of [r.stdout, r.stderr]) for (const line of String(text || '').split(/\r?\n/)) if (line.trim()) lines.push(line);
  }
  if (r.error) emit('warn', `client config sync failed: ${r.error.message}`);
  return { ok: !skipCode && !skipped.length && r.status === 0, lines };
}

export async function mcpUp({ force = false, verify = false, ws = workspaceDir(), nestedTrust = false } = {}) {
  const t = mcpTarget(ws);
  const cat = catalog(ws);
  say(`MCP gateway: ${t.dir}`);
  note(`engine:  ${t.engine}`);
  note(`profile: ${activeProfileName(ws)} (${t.profileDir})`);
  warnLongProfile(ws);
  if (t.auth.forced) warn(`${REQUIRE_TOKEN_ENV}=0 is ignored: a non-loopback gateway always requires the Bearer token`);
  else if (t.auth.optOut) warn(`client auth is OFF (${REQUIRE_TOKEN_ENV}=0): any local process can call every gateway route; unset it to require the token`);
  const names = t.names;
  for (const warning of catalogWarnings(ws)) warn(warning);
  if (!names.length) {
    // Nothing selected means nothing to serve: never fall back to every route.
    note('this workspace selects no MCP servers (domain.json mcp.servers); gojo add-mcp <name> adds one');
    // Artifacts chosen with `gojo artifacts up` keep a gateway for them (and
    // the console) alone: no routes, no credentials, no trust prompt.
    if (artifactsOnlyWanted(ws) && runtimeArtifactsControl()) { await artifactsGatewayUp(ws); return; }
    if (gwRunning(t)) await mcpDown({ explain: false, killUnmanaged: false });
    return;
  }
  if (nestedTrust) assertWorkspaceStillTrusted(ws);
  else await gateWorkspaceTrust(ws);
  ensureNodeRuntime();
  const sync = prepareGatewayCredentials(t);
  repairPackages(t, cat);
  if (!t.packages && needsPackages(cat)) fail('no MCP runtime packages directory: install them under ~/.claude/mcp-servers or set GOJO_MCP_PACKAGES');

  const was = gwRunning(t);
  const info = was ? await gwInfo(t) : null;
  // A gateway started with the other auth setting has to be restarted: it either
  // refuses our clients or serves them without the token the clients now send.
  const unauthorized = was && !info && (await gwRequest(t, 'GET', '/', undefined, 10)).status === 401;
  if (was && (unauthorized || (info && Boolean(info.auth_required) !== t.auth.required))) {
    note('gateway is running with another client-auth setting; restarting it');
    force = true;
  } else if (was && info && !sameGateway(info, t)) {
    note(info.engine_sha256 === t.engineSha256
      ? 'gateway is running a different catalog; restarting it for this profile'
      : 'gateway is running another engine build; restarting it with this one');
    force = true;
  }
  force = force || sync.changed;
  if (!was || force) {
    // Fresh before the first request: the gateway serves this file as is.
    writeMcpManifest(ws, t);
    writeArtifactsMap(ws);
    if (was) await gwShutdown(t, 10);
    for (let i = 0; i < 20 && gwRunning(t); i++) sleep(500);
    launchGateway(t);
    recordCredentials(t.credentials.values);
  }
  note(`gateway: running at ${gatewayBase()}${was && !force ? ' (already up)' : ''}`);

  const live = await gwInfo(t);
  if (!sameGateway(live, t)) fail(`gateway is up but serves a different catalog (gateway ${shortFingerprint(live?.fingerprint)}, profile ${t.fingerprint.slice(0, 12)})`);
  // A gateway that was already up keeps running: mount or unmount the
  // artifacts folders in place instead of restarting it.
  if (was && !force) await reconcileArtifacts(ws, live);
  if (!(await syncClients(ws, { nestedTrust: true }))) process.exitCode = 1;
  const routes = live.servers || [];
  const unavailable = live.unavailable || {};
  const missing = names.filter((n) => !routes.includes(n));
  note(`routes: ${routes.length} registered; ${names.length - missing.length}/${names.length} manifest servers present`);
  for (const [n, why] of Object.entries(unavailable)) warn(`${n}: not served on this machine: ${why}`);
  const absent = missing.filter((n) => !(n in unavailable));
  if (absent.length) warn(`not registered by this gateway: ${absent.join(', ')}`);
  if (verify) await mcpCheck(t, names);
}

/** Start the engine detached with t.serveArgs and t.env, and wait until it answers. */
function launchGateway(t) {
  writeConsoleBridgeFile(t.serveArgs);
  const out = openGatewayLog(t.logDir);
  const child = spawn(hostPython(), [t.engine, '--serve', ...t.serveArgs, '--no-sync-clients'], {
    cwd: t.dir, env: t.env, detached: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.closeSync(out);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = gwRunning(t); if (!up) sleep(500); }
  if (!up) fail(`gateway did not come up on ${gatewayBase()}; see ${path.join(t.logDir, 'custom-mcps.log')}`);
}

/**
 * The gateway for artifacts (and the console) alone: no catalog, no MCP
 * route, no credential, no package or profile resolution, no dotenv file.
 * It needs neither a trust decision nor an environment: it only serves the
 * workspaces' artifacts folders read-only.
 */
export function artifactsOnlyTarget() {
  const auth = effectiveGatewayAuth();
  const control = gatewayControl();
  const env = withGatewayAuthEnv(scrubbedGatewayEnv());
  env.PYTHONDONTWRITEBYTECODE = '1';
  const manifestArgs = engineSupports('--manifest') ? ['--manifest', mcpManifestFile()] : [];
  const serveArgs = [...control.controlArgs, '--no-mcp-routes', '--no-env-file', ...manifestArgs,
    '--artifacts-map', artifactsMapFile(), ...consoleLaunchArgs()];
  return { ...control, auth, env, names: [], serveArgs };
}

/**
 * Serve every workspace's artifacts folder. An artifacts-only gateway of this engine build
 * and auth setting gets it mounted in place; with keepFullGateway, so does a
 * gateway serving MCP routes (`gojo artifacts up` never drops routes).
 * Otherwise whatever runs is stopped and an artifacts-only gateway starts (the
 * `gojo mcp up` path for a workspace that selects no route).
 * Returns { started, mounted, restartNeeded, message }.
 */
export async function artifactsGatewayUp(ws, { keepFullGateway = false } = {}) {
  if (!runtimeArtifactsControl()) fail('this gojo engine cannot serve artifacts without MCP routes; select one (gojo mcp use <name>) and run gojo mcp up');
  const t = artifactsOnlyTarget();
  if (t.auth.forced) warn(`${REQUIRE_TOKEN_ENV}=0 is ignored: a non-loopback gateway always requires the Bearer token`);
  const was = gwRunning(t);
  const info = was ? await gwInfo(t) : null;
  if (was && !info) {
    // Running but not answering us: another auth setting, a lost token, or not gojo.
    const status = (await gwRequest(t, 'GET', '/', undefined, 10)).status;
    if (status !== 401) fail(`a process answers on ${gatewayBase()} but not as the gojo gateway; gojo mcp down stops a gojo gateway`);
  }
  const artifactsOnly = Boolean(was && info && artifactsOnlyGateway(info));
  const current = artifactsOnly && Boolean(info.auth_required) === t.auth.required && info.engine_sha256 === t.engineSha256;
  if (current || (was && !artifactsOnly && keepFullGateway)) {
    const r = await gwSetArtifacts(true, { ws, info });
    return { started: false, mounted: r.ok && r.mounted, restartNeeded: r.restartNeeded, message: r.message, info };
  }
  // Fresh before the first request: the console reads the workspace name from it.
  writeMcpManifest(ws, () => mcpTarget(ws));
  writeArtifactsMap(ws);
  if (was) {
    note(artifactsOnly ? 'restarting the artifacts gateway with this gojo build and settings' : 'restarting the gateway for artifacts only (this workspace selects no MCP route)');
    await gwShutdown(t, 10);
    for (let i = 0; i < 20 && gwRunning(t); i++) sleep(500);
    if (gwRunning(t)) fail('the running gateway did not stop; gojo mcp down stops it');
  }
  launchGateway(t);
  removeGatewayCredentialFiles(); // no credentials were passed to this one
  const live = await gwInfo(t);
  return { started: true, mounted: Boolean(live?.artifacts), restartNeeded: false, message: '', info: live };
}

export async function mcpCheck(t, names) {
  say(`handshake check (${names.length} server(s))`);
  let bad = 0;
  // A gateway from before profile URLs (health without `profile`) is checked at
  // /mcp/<name>, the address the clients keep until gojo mcp up restarts it.
  const info = t.profile ? await gwInfo(t) : null;
  const profile = info && typeof info === 'object' && !Object.hasOwn(info, 'profile') ? null : t.profile;
  for (const n of names) {
    const r = await checkRoute(t, n, { profile });
    note(`${r.ok ? 'ok  ' : 'FAIL'} ${n.padEnd(32)} ${r.detail}`);
    if (!r.ok) bad++;
  }
  if (bad) process.exitCode = 1;
}

// The engine keeps a bearer token beside its installed copy
// (<state>/gateway/token) and a JSON pidfile {pid, started, token} in the log
// dir, both 0600. They are read without following links, only when they are
// private regular files owned by this user, and their contents never printed.
export const gatewayTokenFile = () => (cfg('GOJO_MCP_TOKEN_FILE', '') ? path.resolve(cfg('GOJO_MCP_TOKEN_FILE')) : path.join(gatewayHome(), 'token'));

export function readPrivateFile(file, maxBytes = 8192) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try { fd = fs.openSync(file, flags); } catch { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (!winNative && ((st.mode & 0o777) !== 0o600 || (typeof process.getuid === 'function' && st.uid !== process.getuid()))) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch { return null; } finally { fs.closeSync(fd); }
}

export function gatewayToken() {
  const text = readPrivateFile(gatewayTokenFile(), 4096);
  const token = text?.trim();
  return token && !/\s/.test(token) ? token : null;
}

/** The engine's pidfile, accepted only when its token matches the gateway token. */
export function gatewayPidRecord() {
  const text = readPrivateFile(gatewayPidFile());
  if (!text) return null;
  let record;
  try { record = JSON.parse(text); } catch { return null; } // a pre-0.7 bare-integer pidfile is not trusted
  const token = gatewayToken();
  const pid = Number(record?.pid);
  if (!token || !Number.isInteger(pid) || pid <= 0 || typeof record.token !== 'string') return null;
  const a = Buffer.from(record.token); const b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { pid, started: record.started };
}

/** POST /__shutdown with the engine's bearer token (the engine refuses it without). */
export async function gwShutdown(t, seconds = 5) {
  const token = gatewayToken();
  if (!token) warn(`no usable gateway token at ${gatewayTokenFile()}; the gateway will refuse a graceful shutdown`);
  return gwRequest(t, 'POST', '/__shutdown', '{}', seconds, token ? { Authorization: `Bearer ${token}` } : {});
}

/** Append-only 0600 gateway log, never through a link; rotated past 5 MiB. */
export function openGatewayLog(dir) {
  const file = path.join(dir, 'custom-mcps.log');
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) fail(`${file} is not a regular file; refusing to log through it`);
    if (st.size > Number(cfg('GOJO_MCP_LOG_MAX_BYTES', String(5 * 1024 * 1024)))) fs.renameSync(file, `${file}.1`);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try { fs.fchmodSync(fd, 0o600); } catch { /* Windows */ }
  return fd;
}

/**
 * Unmount /artifacts on the running gateway; an artifacts-only gateway has
 * nothing left to serve and is stopped. Returns { running, stopped, ok, message }.
 */
export async function artifactsGatewayDown() {
  const t = gatewayControl();
  if (!gwRunning(t)) return { running: false, stopped: false, ok: true, message: '' };
  const info = await gwInfo(t, 5);
  if (info && artifactsOnlyGateway(info)) {
    await mcpDown({ explain: false, quiet: true, killUnmanaged: false });
    const stopped = !gwRunning(t);
    return { running: true, stopped, ok: stopped, message: stopped ? '' : 'the artifacts-only gateway did not stop; gojo mcp down stops it' };
  }
  if (info && !info.artifacts) return { running: true, stopped: false, ok: true, message: '' };
  const r = await gwSetArtifacts(false);
  return { running: true, stopped: false, ok: r.ok, message: r.message, restartNeeded: r.restartNeeded };
}

/**
 * Stop the gateway. explain: say that the artifacts mount and the console stop
 * too (the `gojo mcp down` command). killUnmanaged: false for implicit stops,
 * which only ask (POST /__shutdown with this installation's token) and never
 * fall back to signalling a process.
 */
export async function mcpDown({ explain = true, quiet = false, killUnmanaged = true } = {}) {
  const t = gatewayControl();
  if (!gwRunning(t)) {
    fs.rmSync(gatewayPidFile(), { force: true });
    removeGatewayCredentialFiles();
    if (!quiet) note('gateway is not running');
    return;
  }
  // Ask before acting: only a listener that identifies as the gojo engine gets
  // the shutdown request; anything else on the port is never waited on or killed.
  const info = await gwInfo(t, 3);
  const isGojo = info?.engine === 'gojo-mcp';
  if (isGojo) {
    await gwShutdown(t, 5);
    for (let i = 0; i < 20 && gwRunning(t); i++) sleep(500);
  }
  if (gwRunning(t) && !killUnmanaged) {
    // An implicit stop (nothing left to serve) only ever asks a gateway that
    // accepts this installation's token; a listener it cannot prove is its own
    // (another gojo install or state dir on the same port) is left running.
    warn(`the gateway on port ${mcpPort()} did not stop on request; gojo mcp down stops it`);
    return;
  }
  if (gwRunning(t)) {
    // Shutdown refused or ignored (older engine, lost token): stop only a
    // process that is provably the gojo gateway on this port - first the
    // token-verified pidfile, then the port listener if it is the engine.
    let pid = gatewayPidRecord()?.pid || null;
    if (!pidIsGateway(pid)) pid = listenerPid();
    if (!pidIsGateway(pid)) fail(`a process holds port ${mcpPort()} but is not the gojo gateway; refusing to kill it (pid ${pid || '?'})`);
    note(`stopping unmanaged gateway pid ${pid} on port ${mcpPort()}`);
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 20 && gwRunning(t); i++) sleep(500);
  }
  if (gwRunning(t)) fail('gateway is still running after shutdown');
  fs.rmSync(gatewayPidFile(), { force: true });
  removeGatewayCredentialFiles();
  if (quiet) return;
  say('gateway stopped');
  // One process serves the MCP routes, /artifacts and the console.
  if (explain) note('this also stopped the artifacts mount and the console (gojo artifacts down unmounts only the artifacts; gojo mcp up or gojo artifacts up starts them again)');
}

export async function mcpStatus() {
  const t = mcpTarget();
  say('MCP gateway: host');
  note(`engine:   ${t.engine}`);
  note(`runtime:  ${t.dir}`);
  note(`profile:  ${activeProfileName()} (${t.profileDir})`);
  const running = gwRunning(t);
  const info = running ? await gwInfo(t) : null;
  const owned = running && sameGateway(info, t);
  const artifactsOnly = running && artifactsOnlyGateway(info);
  note(`gateway:  ${running ? (owned ? 'running (this profile)' : artifactsOnly ? 'running (artifacts and console only; gojo mcp up adds the MCP routes)' : 'running (different catalog; gojo mcp up will restart it)') : 'stopped'} (${gatewayBase()})`);
  // The profile the running gateway serves comes from its own health document;
  // older engines have none. gojo's engine only ever reports a valid profile
  // name, but whatever answers on the port is not necessarily gojo's: the name
  // is printed only when it passes the profile name rule (as doctor does), so a
  // squatter's text or terminal escapes never reach the output.
  const serving = running && info && Object.hasOwn(info, 'profile') ? info.profile : undefined;
  if (serving !== undefined && serving !== t.profile && !artifactsOnly) {
    const served = serving === null ? 'no profile URLs'
      : typeof serving === 'string' && PROFILE_SEGMENT_RE.test(serving) ? `profile ${serving}` : 'another profile';
    note(`serving:  ${served}; this workspace uses ${t.profile ? `profile ${t.profile}` : '/mcp/<name>'} (gojo mcp up restarts it)`);
  }
  note(`routes:   ${gatewayBase()}${gatewayRoutePath('<name>', t.profile)}${t.profile ? ' (also /mcp/<name>)' : ''}`);
  note(`auth:     ${t.auth.required ? 'client Bearer token required' : `OFF (${REQUIRE_TOKEN_ENV}=0; any local process can call every route)`}${t.auth.forced ? ' (forced: non-loopback gateway)' : ''}${running && info && Boolean(info.auth_required) !== t.auth.required ? '; the running gateway uses the other setting, gojo mcp restart applies it' : ''}`);
  note(`artifacts: ${artifactsStatusText(workspaceDir(), { running, info })}`);
  note(`console:  ${consoleStatusText({ running, info, auth: t.auth })}`);
  note(`manifest: ${running ? gatewayManifestUrl() : `${mcpManifestFile()} (served at ${gatewayManifestUrl()} while the gateway runs)`}`);
  const node = nodeMajor();
  note(`node:     ${node.version}${node.major < 20 ? ' (too old for some stdio servers; install Node 20+)' : ''}`);
  const creds = t.credentials;
  note(`credentials: ${Object.keys(creds.values).length} for ${t.names.length} selected route(s), passed at launch only${creds.missing.length ? `; missing ${creds.missing.join(', ')}` : ''}`);
  const pk = packagesState(t);
  const cat = catalog();
  note(`packages: ${selectedPackagesLine(t.names, cat, pk.ok ? pk.target : null)}`);
  note(`catalog:  ${Object.keys(cat).length} routes in ${t.catalogs.map((c) => path.relative(os.homedir(), c) || c).join(' + ')}`);
  const unavailable = (running && owned ? info?.unavailable : t.describe({ all: true }).unavailable) || {};
  for (const [n, why] of Object.entries(unavailable)) note(`${n.padEnd(32)} unavailable here: ${why}`);
  const names = manifestMcps();
  if (!names.length) { note('manifest lists no MCP servers (gojo add-mcp <name>)'); return; }
  const routes = running ? info?.servers || null : null;
  for (const n of names) {
    const need = (cat[n] || {}).requiredEnv || [];
    const noCred = need.filter((v) => creds.values[v] === undefined);
    const route = routes ? (routes.includes(n) ? 'route ok' : 'route MISSING') : 'gateway down';
    note(`${n.padEnd(32)} ${route}${noCred.length ? `, no value for ${noCred.join(', ')}` : ''}`);
  }
}

// Secrets are read in raw mode: the terminal echoes nothing, and readline's
// line redraws cannot print the value either. Leftover pasted lines are kept
// for the next prompt, so pasting several answers at once still works.
let pendingSecretInput = '';
function hiddenLine(prompt) {
  const input = process.stdin;
  return new Promise((resolve) => {
    const finish = (value) => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      resolve(value.trim());
    };
    // A closed stdin must not leave a prompt pending forever.
    const onEnd = () => { const line = pendingSecretInput; pendingSecretInput = ''; finish(line); };
    const take = () => {
      const m = /[\r\n]/.exec(pendingSecretInput);
      if (!m) return false;
      const line = pendingSecretInput.slice(0, m.index);
      pendingSecretInput = pendingSecretInput.slice(m.index + 1);
      finish(line);
      return true;
    };
    const onData = (chunk) => {
      // Raw mode delivers Ctrl-C as data; treat it as cancelling the prompt.
      if (chunk.toString('utf8').includes('\u0003')) { pendingSecretInput = ''; finish(''); return; }
      pendingSecretInput += chunk.toString('utf8');
      take();
    };
    // Raw mode comes first: the terminal must stop echoing before the prompt
    // is visible, because the answer can arrive the moment it is on screen.
    if (input.isTTY) input.setRawMode(true);
    process.stdout.write(prompt);
    if (take()) return;
    input.once('end', onEnd);
    input.resume();
    input.on('data', onData);
  });
}

/** Like promptSecret, but optional: a blank answer skips the variable. */
export async function promptOptionalSecret(label) {
  return hiddenLine(`  ${label} (input hidden, blank to skip): `);
}

export async function promptSecret(varName) {
  if (process.env[varName]) return process.env[varName]; // supplied, never echoed
  if (!process.stdin.isTTY) fail(`${varName} is required; set it in the environment or run interactively`);
  const value = await hiddenLine(`  ${varName} (input hidden): `);
  if (!value) fail(`${varName} cannot be empty`);
  return value;
}
