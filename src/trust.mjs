/**
 * Trust boundary for shared executable workspace content (P1-1).
 *
 * A shared workspace (and its profile) can make gojo run or install code on
 * this machine: profile checks, declared tools (their check and install
 * commands), repository test commands (run by gojo finish --apply), APM
 * installs, Git plugins, hooks and Claude settings copied into `.claude/`,
 * MCP routes, the gateway hooks module and `.mcpb` bundles. This module turns
 * all of that into one canonical, redacted list of entries (the "surface"),
 * hashes it, and compares it with a machine-local record of what the user
 * last accepted.
 *
 * Guarantees:
 * - Nothing here executes anything, touches the network or imports shared
 *   code. Shared files are only read (to hash their bytes) and parsed as JSON.
 * - Nothing is written into the workspace. The only file written is the trust
 *   store `<stateDir>/trust.json` (mode 0600, regular file, never a symlink),
 *   atomically and under a cross-process lock.
 * - Every failure is closed: an unreadable/corrupt/unsupported store, a
 *   malformed record, or a surface that cannot be resolved is never "trusted".
 * - `-y`/`--yes` is not an input to any decision here; only an explicit
 *   `--trust`, an interactive yes, `gojo trust`, `gojo new` or the one-time
 *   upgrade migration can record trust.
 *
 * Trust store schema (`<stateDir>/trust.json`, schemaVersion 1):
 *
 *   {
 *     "schemaVersion": 1,
 *     "workspaces": {
 *       "<workspace real path>": {
 *         "surfaceDigest": "<64 lowercase hex: surfaceDigest(entries)>",
 *         "trustedAt": "<ISO-8601 UTC>",
 *         "trustedBy": "migration|new|prompt|flag|command",
 *         "cliVersion": "<gojo version that recorded it>",
 *         "summary": ["<the describe() lines shown when it was recorded>"],
 *         "entries": [<redacted canonical entries; the digest is recomputed from them on read>]
 *       }
 *     }
 *   }
 *
 * Policy (when to gate, prompting, flags, settings keys) stays in gojo.mjs;
 * this module exposes the predicates, the pure gate decision and the exact
 * user-facing strings.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from './errors.mjs';

export const TRUST_SCHEMA_VERSION = 1;
export const SURFACE_FORMAT = 1;
export const TRUST_FILE = 'trust.json';
export const TRUSTED_BY = Object.freeze(['migration', 'new', 'prompt', 'flag', 'command', 'source']);
/** Entry kinds in display order. `skill-instructions` is informational only. */
export const KINDS = Object.freeze([
  'profile-source', 'profile-check', 'tool', 'repo-test', 'apm-install', 'git-plugin', 'hook-asset',
  'claude-asset', 'mcp-route', 'mcp-hook', 'mcp-bundle', 'skill-instructions',
]);
export const INFORMATIONAL_KINDS = Object.freeze(['skill-instructions']);
const PLUGIN_KINDS = new Set(['apm-install', 'git-plugin']);
const MCP_KINDS = new Set(['mcp-route', 'mcp-hook', 'mcp-bundle']);
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const REDACTED = '<redacted>';
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;

// ── exact user-facing strings ───────────────────────────────────────────────
// gojo.mjs throws/prints these unchanged; UserError adds the `error: ` prefix.
export const PROMPT_QUESTION = 'Trust this workspace and run these? [y/N]';
export const notTrustedMessage = (ws) =>
  `${ws} is not trusted: review with gojo trust --show, then run gojo trust (or pass --trust)`;
export const unknownMessage = (ws, reason) =>
  `${ws} cannot be checked for trust: ${reason}; fix it, review with gojo trust --show, then run gojo trust`;
export const changedDuringRunMessage = (ws) =>
  `${ws} changed after it was trusted in this run; nothing new was run: review with gojo trust --show, then run gojo trust (or pass --trust)`;
export const resumeChangedMessage = (ws) =>
  `${ws} changed since gojo new created it: review with gojo trust --show --workspace ${ws}, then run gojo trust --workspace ${ws}`;
export const declinedMessage = (ws) => `${ws} was not trusted; nothing was run`;
export const recordedMessage = (ws, digest) => `recorded trust for ${ws} (surface ${digest})`;
export const revokedMessage = (ws) => `revoked trust for ${ws}; nothing was uninstalled, and the next gated command will ask again`;
export const notRecordedMessage = (ws) => `${ws} had no trust record; nothing was changed`;
export const migrationNote = (name) => `recorded trust for existing workspace ${name}; future changes will ask`;
export const migrationPendingWarning = (name, reason) =>
  `trust for existing workspace ${name} was not recorded (${reason}); review with gojo trust --show, then run gojo trust`;
export const corruptStoreMessage = (file, why) =>
  `${file} is not a valid gojo trust store (${why}); every workspace is untrusted until you run gojo trust`;

/** A trust failure the CLI reports as `error: <message>` and exit 1. */
export class TrustError extends UserError {
  constructor(message, trustCode, details = {}) {
    super(message);
    this.name = 'TrustError';
    this.trustCode = trustCode;
    Object.assign(this, details);
  }
}
const inputError = (message) => new TrustError(message, 'invalid-input');

// ── canonical form and hashing ──────────────────────────────────────────────

/** Stable JSON: object keys sorted, null/undefined object fields omitted, array order kept. */
export function canonicalJson(value) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : norm(x)));
    if (v && typeof v === 'object') {
      const out = {};
      for (const key of Object.keys(v).sort()) if (v[key] !== undefined && v[key] !== null) out[key] = norm(v[key]);
      return out;
    }
    if (typeof v === 'number' && !Number.isFinite(v)) throw inputError('non-finite number in trust surface');
    return v;
  };
  return JSON.stringify(norm(value));
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const entryKey = (e) => `${e.kind}:${e.id}`;
const compareEntries = (a, b) =>
  (KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
  (String(a.source ?? '') < String(b.source ?? '') ? -1 : String(a.source ?? '') > String(b.source ?? '') ? 1 : 0);
const isDigestEntry = (e) => !INFORMATIONAL_KINDS.includes(e.kind);

/**
 * SHA-256 of the canonical surface: format version plus the non-informational
 * entries sorted by (kind, id, source). Accepts a surface or an entry array.
 */
export function surfaceDigest(surfaceOrEntries) {
  const entries = Array.isArray(surfaceOrEntries) ? surfaceOrEntries : surfaceOrEntries?.entries;
  if (!Array.isArray(entries)) throw inputError('surfaceDigest needs a surface or an entry list');
  const hashed = entries.filter(isDigestEntry).slice().sort(compareEntries);
  return sha256(canonicalJson({ format: SURFACE_FORMAT, entries: hashed }));
}

/**
 * Same byte format and ordering as gojo.mjs fileTreeHash (symlinks hashed as
 * their link text, never followed). `exclude` lists relative paths
 * ('bundles', 'mcp/hooks.py') skipped with everything below them.
 */
export function treeHash(target, { exclude = [] } = {}) {
  const skip = new Set(exclude);
  const h = crypto.createHash('sha256');
  const walk = (p, rel) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        if (skip.has(`${rel}/${name}`.slice(1))) continue;
        walk(path.join(p, name), `${rel}/${name}`);
      }
    } else if (st.isFile()) { h.update(`F${rel}\0`); h.update(fs.readFileSync(p)); }
  };
  walk(target, '');
  return h.digest('hex');
}

/** Relative file list of a tree (sorted, symlinks listed, never followed). */
function treeFiles(root, { exclude = [] } = {}) {
  const skip = new Set(exclude);
  const out = [];
  const walk = (p, rel) => {
    const st = fs.lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      for (const name of fs.readdirSync(p).sort()) {
        const child = rel ? `${rel}/${name}` : name;
        if (!skip.has(child)) walk(path.join(p, name), child);
      }
    } else out.push(rel || path.basename(p));
  };
  walk(root, '');
  return out;
}

const fileSha256 = (file) => sha256(fs.readFileSync(file));

// ── redaction ───────────────────────────────────────────────────────────────

const CREDENTIAL_QUERY = /([?&][^=&\s#]*(?:token|secret|key|password|passwd|sig|signature|credential|auth)[^=&\s#]*=)[^&\s#]*/gi;

/** Redact URL credentials (password userinfo, any http(s) userinfo, credential query values) and known secret values. */
export function redactString(value, secrets = []) {
  let out = String(value)
    .replace(/\b(https?:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*@/gi, `$1${REDACTED}@`)
    .replace(CREDENTIAL_QUERY, `$1${REDACTED}`);
  for (const secret of secrets) if (secret && out.includes(secret)) out = out.split(secret).join(REDACTED);
  return out;
}

function redactDeep(value, secrets) {
  if (typeof value === 'string') return redactString(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets));
  if (value && typeof value === 'object') {
    // Entries are kept in canonical shape: null/undefined fields are dropped.
    const out = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) out[k] = redactDeep(v, secrets);
    return out;
  }
  return value;
}

/** Secret values worth redacting: strings of 4+ characters, longest first so overlaps redact fully. */
function secretList(values) {
  return [...new Set((values || []).filter((v) => typeof v === 'string' && v.length >= 4))].sort((a, b) => b.length - a.length);
}

// ── input validation ────────────────────────────────────────────────────────

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/** Canonical workspace key: an absolute, existing directory, by real path. */
export function canonicalWorkspace(ws) {
  if (typeof ws !== 'string' || !ws || ws.includes('\0') || !path.isAbsolute(ws)) {
    throw inputError(`workspace must be an absolute path, got ${JSON.stringify(ws)}`);
  }
  let real;
  try { real = fs.realpathSync(ws); } catch { throw inputError(`workspace ${ws} does not exist`); }
  if (!fs.statSync(real).isDirectory()) throw inputError(`workspace ${ws} is not a directory`);
  return real;
}

const nativePath = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
/** One folder written in two letter cases, on a disk that ignores case. */
const sameSpelledFolder = (a, b) => a === b || (a.toLowerCase() === b.toLowerCase() && nativePath(a) !== null && nativePath(a) === nativePath(b));

/**
 * The key `ws` has in a map of workspaces. gojo before 0.42.0 used the path as it was
 * typed, so what the user accepted may be stored in another letter case. The exact
 * spelling wins; without any row the answer is `ws`.
 */
export const recordKey = (rows, ws) => (!rows || Object.hasOwn(rows, ws) ? ws : Object.keys(rows).find((key) => sameSpelledFolder(key, ws)) ?? ws);

/** What the store says about `ws`: { record } or { invalid: reason }, or nothing. */
export function storedTrust(store, ws) {
  const key = recordKey({ ...store?.records, ...store?.invalid }, ws);
  return { record: store?.records?.[key], invalid: store?.invalid?.[key] };
}

/** A relative path inside `root` (lexically and after resolving symlinks), or an error. */
function containedPath(root, rel, label) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
    throw inputError(`${label} must be a relative path inside the workspace, got ${JSON.stringify(rel)}`);
  }
  const full = path.resolve(root, rel);
  let real = full;
  try { real = fs.realpathSync(full); } catch { return { full, exists: false }; }
  const inside = (p) => p === root || p.startsWith(`${root}${path.sep}`);
  if (!inside(real)) throw inputError(`${label} ${rel} resolves outside the workspace`);
  return { full, exists: true };
}

function readJsonFile(file, label, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw inputError(`cannot read ${label} at ${file}: ${e.code || e.message}`);
  }
  let doc;
  try { doc = JSON.parse(text); } catch (e) { throw inputError(`${label} at ${file} is invalid JSON: ${e.message}`); }
  if (!isObject(doc)) throw inputError(`${label} at ${file} must contain a JSON object`);
  return doc;
}

function argvList(value, label) {
  if (!Array.isArray(value) || !value.length || !value.every((a) => typeof a === 'string')) {
    throw inputError(`${label} must be a non-empty array of strings`);
  }
  return value.slice();
}

// ── surface collection ──────────────────────────────────────────────────────

/**
 * Compute the trust surface of one workspace without running anything.
 *
 * context:
 *   workspace            absolute workspace path (canonicalized to its real path)
 *   profile              { name, kind: bundled|home|workspace|git, dir, ref?, url?, commit? }
 *                        from activeProfileInfo()/activeProfileDir(); omit or set
 *                        `unresolved` when it cannot be resolved
 *   unresolved           reason string: the caller could not resolve the profile/cache
 *   manifest             parsed effective profile gojo.json (default: read <dir>/gojo.json)
 *   plugins              parsed plugins.json doc (default: <dir>/plugins.json if present)
 *   pluginResolutions    { <plugin name>: { commit, treeSha256 } | { commit, dir } } from the
 *                        Git-plugin prepare phase (fetch/stage only, nothing installed)
 *   domain               parsed effective domain.json (with domain.local.json merged)
 *   selectedRoutes       route names (default: domain.mcp.servers)
 *   catalog              { file, doc? } environment catalog (default: <dir>/mcp-catalog.json)
 *   bundleFiles          { <route>: absolute .mcpb path } when the caller resolved them
 *   bundleSources        resolved [{ origin, repository, ref?, path?, commit?, bundles?: [{file, sha256}] }]
 *                        (default: declarations from gojo.json and domain.json)
 *   secrets              credential-store values to redact
 *   env                  environment for selected routes' requiredEnv values (default process.env)
 *   options              { noPlugins, noMcp } remove those kinds for this invocation
 *
 * Returns { workspace, resolvable, reasons[], entries[], digest, empty, locations, options }.
 * Malformed input throws TrustError('invalid-input'); an unresolvable profile,
 * an unstaged Git plugin or an unreadable referenced file yields resolvable:false.
 */
export function collectTrustSurface(context = {}) {
  if (!isObject(context)) throw inputError('trust context must be an object');
  const workspace = canonicalWorkspace(context.workspace);
  const options = { noPlugins: Boolean(context.options?.noPlugins), noMcp: Boolean(context.options?.noMcp) };
  const env = isObject(context.env) ? context.env : process.env;
  const reasons = [];
  const entries = [];
  const locations = { workspace };
  const domain = context.domain === undefined ? {} : context.domain;
  if (!isObject(domain)) throw inputError('domain must be an object');
  const selected = context.selectedRoutes ?? domain.mcp?.servers ?? [];
  if (!Array.isArray(selected) || !selected.every((r) => typeof r === 'string')) throw inputError('selected MCP routes must be an array of names');

  const profile = context.profile;
  let profileDir = null;
  let manifest = {};
  if (context.unresolved) {
    reasons.push(String(context.unresolved));
  } else if (!isObject(profile) || !nonEmptyString(profile.dir)) {
    reasons.push('the workspace profile is not resolved');
  } else if (!fs.existsSync(path.join(profile.dir, 'gojo.json'))) {
    reasons.push(`profile ${profile.name || '(unnamed)'} is missing at ${profile.dir}`);
  } else {
    profileDir = fs.realpathSync(profile.dir);
    locations.profile = profileDir;
    manifest = context.manifest === undefined ? readJsonFile(path.join(profileDir, 'gojo.json'), 'profile gojo.json') : context.manifest;
    if (!isObject(manifest)) throw inputError('profile manifest must be an object');
  }

  // The catalog is parsed strictly only when MCP is in scope. Under --no-mcp it
  // is still read leniently so the hooks module stays excluded from the
  // profile tree hash: the surface must not shift with invocation flags.
  let catalogInfos = [];
  const catalogSpecs = context.catalogs !== undefined
    ? context.catalogs
    : (context.catalog ? [context.catalog] : (profileDir ? [{}] : []));
  if (!Array.isArray(catalogSpecs)) throw inputError('trust catalogs must be an array');
  if (catalogSpecs.length) {
    const load = () => catalogSpecs.map((spec) => loadCatalog(context, profileDir, spec));
    if (!options.noMcp) catalogInfos = load();
    else { try { catalogInfos = load(); } catch { catalogInfos = []; } }
  }
  // Selected routes' requiredEnv values are credentials too.
  const routeSecrets = [];
  for (const name of selected) {
    for (const info of catalogInfos) {
      for (const key of info?.servers?.[name]?.requiredEnv || []) if (typeof env[key] === 'string') routeSecrets.push(env[key]);
    }
  }
  if (context.secrets !== undefined && !Array.isArray(context.secrets)) throw inputError('secrets must be an array of strings');
  const secrets = secretList([...(context.secrets || []), ...routeSecrets]);
  const add = (entry) => entries.push(redactDeep(entry, secrets));

  if (profileDir) {
    const kind = String(profile.kind || 'unknown');
    if (kind === 'git' && !HEX40.test(String(profile.commit || '').toLowerCase())) {
      reasons.push(`git profile ${profile.name} has no resolved commit`);
    }
    // Files represented by their own entries are excluded so editing one check
    // shows as that check, not also as a profile change. Anything else in the
    // profile (scripts a check or route may call) is covered here.
    const exclude = ['.git', '.DS_Store', 'gojo.json', 'plugins.json', 'mcp-catalog.json', 'bundles'];
    for (const info of catalogInfos) if (info?.hooksRel && info.base === profileDir) exclude.push(path.posix.normalize(info.hooksRel.replace(/\\/g, '/')));
    add({
      kind: 'profile-source', id: String(profile.name || path.basename(profileDir)), source: 'profile',
      profileKind: kind, url: profile.url || undefined, ref: profile.ref || undefined,
      commit: profile.commit ? String(profile.commit).toLowerCase() : undefined,
      path: profile.path || undefined,
      contentSha256: treeHash(profileDir, { exclude }),
    });
    collectChecks(manifest, add);
  }
  collectTools(manifest, domain, add);
  for (const entry of repoTestEntries(domain)) add(entry);

  if (!options.noPlugins) collectApm(domain, profileDir, context, add, reasons);
  collectAssets(workspace, domain, add);
  if (!options.noMcp) collectMcpCatalogs(selected, catalogInfos, context, manifest, domain, add, reasons);

  entries.sort(compareEntries);
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(entryKey(e))) throw inputError(`duplicate trust entry ${entryKey(e)}`);
    seen.add(entryKey(e));
  }
  const resolvable = reasons.length === 0;
  const executable = entries.filter((e) => isDigestEntry(e) && e.kind !== 'profile-source' && !e.absent && !e.missing);
  return {
    workspace,
    resolvable,
    reasons,
    entries,
    digest: resolvable ? surfaceDigest(entries) : null,
    empty: executable.length === 0,
    locations,
    options,
  };
}

function collectChecks(manifest, add) {
  if (manifest.checks === undefined) return;
  if (!Array.isArray(manifest.checks)) throw inputError('profile gojo.json checks must be an array');
  const names = new Map();
  manifest.checks.forEach((c, i) => {
    if (!isObject(c) || !nonEmptyString(c.name)) throw inputError(`profile gojo.json checks[${i}] needs a name`);
    const argv = argvList(c.command, `profile gojo.json checks[${i}].command`);
    const fix = c.fix === undefined ? undefined : argvList(c.fix, `profile gojo.json checks[${i}].fix`);
    const count = (names.get(c.name) || 0) + 1;
    names.set(c.name, count);
    add({
      kind: 'profile-check', id: count === 1 ? c.name : `${c.name}#${count}`, source: 'profile/gojo.json', argv, fix,
      remedy: (c.missing || c.failing) ? { missing: c.missing || undefined, failing: c.failing || undefined } : undefined,
    });
  });
}

const TOOL_PLATFORMS = ['darwin', 'linux', 'win32'];

/**
 * Declared tools: `gojo setup` runs each tool's `check` and, after a yes,
 * its `install`. Same merge as setup (src/core/tools.mjs mergeTools): the
 * environment's list, then the workspace's, a workspace entry replacing the
 * environment entry of the same name. The whole declared `install` (every
 * platform) is hashed, so an edit for any platform asks again.
 */
function collectTools(manifest, domain, add) {
  // Messages match src/core/tools.mjs toolsProblems, which setup also reports.
  const isArgv = (v) => Array.isArray(v) && v.length > 0 && v.every((a) => typeof a === 'string' && a);
  const read = (list, file, source) => {
    if (list === undefined) return [];
    if (!Array.isArray(list)) throw inputError(`${file}: tools must be an array`);
    return list.map((t, i) => {
      const at = `${file}: tools[${i}]`;
      if (!isObject(t) || !nonEmptyString(t.name)) throw inputError(`${at} needs a name`);
      if (!isArgv(t.check)) throw inputError(`${at} needs a non-empty check argument array`);
      let install;
      if (t.install === undefined) install = undefined;
      else if (isArgv(t.install)) install = t.install.slice();
      else if (isObject(t.install) && Object.keys(t.install).length) {
        install = {};
        for (const key of Object.keys(t.install)) {
          if (!TOOL_PLATFORMS.includes(key)) throw inputError(`${at} install platform '${key}' must be one of ${TOOL_PLATFORMS.join(', ')}`);
          if (!isArgv(t.install[key])) throw inputError(`${at} install.${key} must be a non-empty argument array`);
          install[key] = t.install[key].slice();
        }
      } else throw inputError(`${at} install must be an argument array, or an object of argument arrays keyed by platform (${TOOL_PLATFORMS.join(', ')})`);
      return { name: t.name, check: t.check.slice(), install, source };
    });
  };
  const merged = new Map();
  for (const t of [...read(manifest.tools, 'profile gojo.json', 'profile/gojo.json'), ...read(domain.tools, 'domain.json', 'workspace/domain.json')]) merged.set(t.name, t);
  for (const t of merged.values()) add({ kind: 'tool', id: t.name, source: t.source, check: t.check, install: t.install });
}

const trimSlashes = (p) => String(p).replace(/^\/+|\/+$/g, '');

/**
 * The test commands domain.json declares on repositories (repositories.items),
 * which gojo finish --apply runs in task worktrees through a shell. Each is a
 * trust entry keyed by the repository path, so adding or changing one asks for
 * trust again like a changed tool does. Entries are not redacted here.
 */
export function repoTestEntries(domain) {
  const items = domain?.repositories?.items;
  if (items === undefined) return [];
  if (!Array.isArray(items)) throw inputError('domain.json: repositories.items must be an array');
  const out = [];
  for (const item of items) {
    if (!isObject(item) || item.test === undefined) continue;
    if (!nonEmptyString(item.path)) throw inputError('domain.json: a repository that declares test needs a path');
    if (!nonEmptyString(item.test)) throw inputError(`domain.json: repository ${item.path}: test must be a non-empty command`);
    out.push({ kind: 'repo-test', id: trimSlashes(item.path), source: 'workspace/domain.json', command: item.test.trim() });
  }
  return out;
}

function collectApm(domain, profileDir, context, add, reasons) {
  (domain.skills || []).forEach((item, i) => {
    if (!isObject(item)) throw inputError(`domain.json skills[${i}] must be an object`);
    if (item.source !== 'apm') return;
    if (!nonEmptyString(item.package) || item.package.startsWith('-')) throw inputError(`domain.json skills[${i}].package must be an APM package spec`);
    // The id drops the #version so a version bump reads as a change, not a remove plus an add.
    add({ kind: 'apm-install', id: `domain:${item.package.replace(/#.*$/, '')}`, source: 'workspace/domain.json', spec: item.package, scope: 'user-global' });
  });
  let doc = context.plugins;
  if (doc === undefined) doc = profileDir ? readJsonFile(path.join(profileDir, 'plugins.json'), 'profile plugins.json', { plugins: [] }) : { plugins: [] };
  if (!isObject(doc) || !Array.isArray(doc.plugins ?? [])) throw inputError('plugins.json must contain a plugins array');
  const resolutions = isObject(context.pluginResolutions) ? context.pluginResolutions : {};
  if (doc.marketplace !== undefined) {
    const mp = doc.marketplace;
    if (!isObject(mp) || !nonEmptyString(mp.name) || !nonEmptyString(mp.repo)) throw inputError('plugins.json marketplace needs a name and repo');
    add({ kind: 'apm-install', id: `marketplace:${mp.name}`, source: 'profile/plugins.json', repository: mp.repo, ref: mp.ref || undefined });
  }
  (doc.plugins || []).forEach((p, i) => {
    if (!isObject(p) || !nonEmptyString(p.name)) throw inputError(`plugins.json plugins[${i}] needs a name`);
    if (p.kind === 'apm') {
      if (!nonEmptyString(p.package) || p.package.startsWith('-')) throw inputError(`plugins.json plugins[${i}].package must be an APM package spec`);
      add({ kind: 'apm-install', id: `profile:${p.name}`, source: 'profile/plugins.json', spec: p.package, aliasOf: p.aliasOf || undefined, scope: 'user-global' });
    } else if (p.kind === 'git-subdir') {
      if (!nonEmptyString(p.repo) || !nonEmptyString(p.ref)) throw inputError(`plugins.json plugins[${i}] needs repo and ref`);
      const r = resolutions[p.name];
      let commit = null;
      let staged = null;
      if (isObject(r)) {
        commit = HEX40.test(String(r.commit || '').toLowerCase()) ? String(r.commit).toLowerCase() : null;
        if (HEX64.test(String(r.treeSha256 || ''))) staged = r.treeSha256;
        else if (nonEmptyString(r.dir) && fs.existsSync(r.dir)) staged = treeHash(r.dir, { exclude: ['.git'] });
      }
      if (!commit || !staged) reasons.push(`git plugin ${p.name} is not staged yet (resolve its commit before checking trust)`);
      add({
        kind: 'git-plugin', id: `profile:${p.name}`, source: 'profile/plugins.json', repository: p.repo, ref: p.ref,
        path: p.path || undefined, aliasOf: p.aliasOf || undefined, sanitize: p.sanitize || undefined,
        commit: commit || undefined, contentSha256: staged || undefined, scope: 'user-global',
      });
    } else {
      throw inputError(`plugins.json plugins[${i}].kind must be git-subdir or apm`);
    }
  });
}

function collectAssets(workspace, domain, add) {
  (domain.skills || []).forEach((item, i) => {
    if (!isObject(item) || item.source !== 'local') return;
    const target = item.target || 'skills';
    if (!['skills', 'hooks', 'claude'].includes(target)) throw inputError(`domain.json skills[${i}].target '${target}' is not supported`);
    const { full, exists } = containedPath(workspace, item.path, `domain.json skills[${i}].path`);
    const kind = target === 'hooks' ? 'hook-asset' : target === 'claude' ? 'claude-asset' : 'skill-instructions';
    const destination = target === 'claude' ? '.claude' : `.claude/${target}`;
    const base = { kind, id: `${target}:${item.path}`, source: `workspace/${item.path}`, destination };
    if (!exists) { add({ ...base, absent: true }); return; }
    const stat = fs.statSync(full);
    if (!stat.isDirectory()) throw inputError(`domain.json skills[${i}].path ${item.path} must be a directory`);
    const files = treeFiles(full, { exclude: ['.DS_Store'] });
    // Sync may create an empty source directory after the first gate. Absent
    // and empty both copy no code, so they must have the same canonical entry.
    if (!files.length) { add({ ...base, absent: true }); return; }
    add({ ...base, files, contentSha256: treeHash(full, { exclude: ['.DS_Store'] }) });
  });
}

function loadCatalog(context, profileDir, spec = {}) {
  let file = spec.file;
  if (!file && profileDir) file = path.join(profileDir, 'mcp-catalog.json');
  if (!file) return null;
  let doc = spec.doc;
  if (doc === undefined) doc = readJsonFile(file, 'MCP catalog', {});
  if (!isObject(doc)) throw inputError('MCP catalog must be an object');
  const rawServers = isObject(doc.servers) ? doc.servers : Object.fromEntries(Object.entries(doc).filter(([k]) => k !== 'hooks'));
  const aliases = isObject(spec.aliases) ? spec.aliases : {};
  const servers = Object.fromEntries(Object.entries(rawServers).map(([name, def]) => [aliases[name] || name, def]));
  const hookSpec = doc.hooks;
  const hooksRel = isObject(hookSpec) ? hookSpec.module : typeof hookSpec === 'string' ? hookSpec : undefined;
  if (hooksRel !== undefined && !nonEmptyString(hooksRel)) throw inputError('MCP catalog hooks.module must be a path');
  let base = path.dirname(file);
  try { base = fs.realpathSync(base); } catch { /* missing catalog: nothing to read below it */ }
  const label = profileDir && base === profileDir ? 'profile/mcp-catalog.json' : file;
  return { file, base, servers, hooksRel, label };
}

function collectMcpCatalogs(selected, infos, context, manifest, domain, add, reasons) {
  if (!infos.length) return;
  const present = new Set();
  infos.forEach((info, index) => {
    if (!info) return;
    const names = [...new Set(selected)].filter((name) => Object.hasOwn(info.servers, name));
    for (const name of names) present.add(name);
    collectMcp(names, info, context, manifest, domain, add, reasons, index === 0);
  });
  const missing = [...new Set(selected)].filter((name) => !present.has(name));
  const first = infos.find(Boolean);
  if (first && missing.length) collectMcp(missing, { ...first, servers: {}, hooksRel: undefined }, context, manifest, domain, add, reasons, false);
}

function collectMcp(selected, info, context, manifest, domain, add, reasons, includeSources = true) {
  if (!info) return;
  for (const name of [...new Set(selected)].sort()) {
    const def = info.servers[name];
    if (!isObject(def)) { add({ kind: 'mcp-route', id: name, source: info.label, missing: true }); continue; }
    const transport = def.mcpb ? 'mcpb' : def.url ? 'http' : def.command ? 'stdio' : 'other';
    if (def.command !== undefined) argvList(def.command, `MCP route ${name} command`);
    add({ kind: 'mcp-route', id: name, source: info.label, transport, definition: def });
    if (transport === 'mcpb') {
      const pin = String(def.sha256 || '').toLowerCase() || undefined;
      const file = bundlePath(context.bundleFiles?.[name], String(def.mcpb), info.base);
      let actual;
      if (file) {
        try { actual = fileSha256(file); } catch (e) { reasons.push(`MCP bundle for ${name} is unreadable: ${e.code || e.message}`); }
      }
      // The gateway refuses a bundle whose bytes differ from its pin, so a
      // matching file is fully described by the pin; record bytes only when they differ.
      add({
        kind: 'mcp-bundle', id: name, source: info.label, file: String(def.mcpb), sha256: pin,
        contentSha256: actual && actual !== pin ? actual : undefined, pinMismatch: actual && pin && actual !== pin ? true : undefined,
        unpinnedPresent: actual && !pin ? true : undefined,
      });
    }
  }
  if (info.hooksRel) {
    const module = path.resolve(info.base, info.hooksRel);
    let content;
    try { content = fileSha256(module); } catch (e) { reasons.push(`MCP hooks module ${info.hooksRel} is unreadable: ${e.code || e.message}`); }
    add({ kind: 'mcp-hook', id: info.hooksRel, source: info.label, runtime: 'python (imported by the gojo gateway)', contentSha256: content });
  }
  const sources = !includeSources ? [] : context.bundleSources !== undefined ? context.bundleSources : [
    ...(manifest.bundleSources || []).map((s) => ({ ...s, origin: 'profile' })),
    ...(domain.mcp?.bundleSources || []).map((s) => ({ ...s, origin: 'workspace' })),
  ];
  if (!Array.isArray(sources)) throw inputError('bundleSources must be an array');
  sources.forEach((s, i) => {
    if (!isObject(s) || !nonEmptyString(s.repository)) throw inputError(`bundleSources[${i}] needs a repository`);
    const origin = s.origin === 'workspace' ? 'workspace' : 'profile';
    const bundles = Array.isArray(s.bundles)
      ? s.bundles.map((b) => ({ file: String(b.file), sha256: String(b.sha256 || '').toLowerCase() || undefined }))
        .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      : undefined;
    add({
      kind: 'mcp-bundle', id: `source:${origin}:${s.repository}#${s.path || '.'}`,
      source: origin === 'profile' ? 'profile/gojo.json' : 'workspace/domain.json',
      repository: s.repository, ref: s.ref || undefined, path: s.path || undefined,
      commit: s.commit ? String(s.commit).toLowerCase() : undefined, bundles,
    });
  });
}

function bundlePath(explicit, value, base) {
  if (nonEmptyString(explicit)) return fs.existsSync(explicit) ? explicit : null;
  let candidate;
  if (value.startsWith('~')) candidate = path.join(os.homedir(), value.slice(1));
  else if (path.isAbsolute(value)) candidate = value;
  else candidate = path.resolve(base, value.startsWith('./') ? value.slice(2) : value);
  return fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : null;
}

// ── comparison ──────────────────────────────────────────────────────────────

/** Added/removed/changed entry ids (`kind:id`) and, for changed ones, the differing fields. */
export function diffTrustSurfaces(previous, current) {
  const list = (s) => (Array.isArray(s) ? s : s?.entries || []).filter(isDigestEntry);
  const before = new Map(list(previous).map((e) => [entryKey(e), e]));
  const after = new Map(list(current).map((e) => [entryKey(e), e]));
  const added = [];
  const removed = [];
  const changed = [];
  const fields = {};
  for (const [key, e] of after) {
    const old = before.get(key);
    if (!old) { added.push(key); continue; }
    if (canonicalJson(old) === canonicalJson(e)) continue;
    changed.push(key);
    const names = new Set([...Object.keys(old), ...Object.keys(e)]);
    fields[key] = [...names].filter((n) => canonicalJson(old[n] ?? null) !== canonicalJson(e[n] ?? null)).sort();
  }
  for (const key of before.keys()) if (!after.has(key)) removed.push(key);
  return { added: added.sort(), removed: removed.sort(), changed: changed.sort(), fields };
}

/**
 * Compare a computed surface with the store. Status:
 *   trusted    the recorded entries cover every current entry exactly
 *              (equal digest, or a strict subset, e.g. under --no-plugins),
 *              or there is nothing executable at all (empty surface)
 *   changed    a record exists but something was added or changed
 *   untrusted  no usable record (none, malformed, or the store is corrupt)
 *   unknown    the surface cannot be resolved; never trusted, never recordable
 */
export function compareTrust(surface, store) {
  const ws = surface.workspace;
  const { record: recordedInfo, invalid } = storedTrust(store, ws);
  const base = { workspace: ws, surfaceDigest: surface.digest, recordedDigest: recordedInfo?.surfaceDigest || null };
  if (!surface.resolvable) {
    return { ...base, status: 'unknown', reason: surface.reasons.join('; '), diff: emptyDiff() };
  }
  // Nothing would run or be installed: the gate never asks (PRD: the bundled base never prompts).
  if (surface.empty) return { ...base, status: 'trusted', empty: true, diff: emptyDiff() };
  if (store?.corrupt) return { ...base, status: 'untrusted', reason: store.corrupt, diff: fullDiff(surface) };
  if (invalid) return { ...base, status: 'untrusted', reason: `the trust record is malformed: ${invalid}`, diff: fullDiff(surface) };
  if (!recordedInfo) return { ...base, status: 'untrusted', reason: 'no trust record', diff: fullDiff(surface) };
  if (recordedInfo.surfaceDigest === surface.digest) return { ...base, status: 'trusted', diff: emptyDiff(), record: recordedInfo };
  const diff = diffTrustSurfaces(recordedInfo.entries, surface.entries);
  if (!diff.added.length && !diff.changed.length) return { ...base, status: 'trusted', subset: true, diff, record: recordedInfo };
  return { ...base, status: 'changed', diff, record: recordedInfo };
}
const emptyDiff = () => ({ added: [], removed: [], changed: [], fields: {} });
const fullDiff = (surface) => ({ ...emptyDiff(), added: surface.entries.filter(isDigestEntry).map(entryKey).sort() });

// ── describe ────────────────────────────────────────────────────────────────

const GROUPS = {
  'profile-source': 'Profile (where the rest comes from)',
  'profile-check': 'Checks - commands gojo setup runs on this machine',
  tool: 'Tools - gojo setup runs each check, and the install command after you say yes',
  'repo-test': 'Repository tests - gojo finish --apply runs each command through a shell in the task worktree',
  'apm-install': 'APM installs - installed user-global into Claude Code by gojo sync',
  'git-plugin': 'Git plugins - fetched by gojo, then installed user-global into Claude Code by APM',
  'hook-asset': 'Hooks - copied into <ws>/.claude/hooks; Claude Code runs them',
  'claude-asset': 'Claude files - copied into <ws>/.claude; Claude Code applies them (hooks, permissions, settings)',
  'mcp-route': 'MCP servers - started by the gojo gateway (gojo sync, gojo mcp up) and registered with MCP clients',
  'mcp-hook': 'MCP hooks module - Python code the gojo gateway imports',
  'mcp-bundle': 'MCP bundles - unpacked and launched by the gojo gateway',
  'skill-instructions': 'Skills - instructions, not code (shown for completeness; not part of trust)',
};

const short = (hex) => (hex ? String(hex).slice(0, 12) : '');
function entryDetail(e) {
  switch (e.kind) {
    case 'profile-source':
      return `${e.profileKind}${e.url ? ` ${e.url}` : ''}${e.path ? ` folder ${e.path}` : ''}${e.ref ? ` ref ${e.ref}` : ''}${e.commit ? ` commit ${short(e.commit)}` : ''}`;
    case 'profile-check': return `${e.argv.map(shellWord).join(' ')}`;
    case 'tool': {
      const cmd = (argv) => argv.map(shellWord).join(' ');
      const install = !e.install ? 'no install command'
        : Array.isArray(e.install) ? `install ${cmd(e.install)}`
          : Object.keys(e.install).sort().map((p) => `install on ${p}: ${cmd(e.install[p])}`).join('; ');
      return `check ${cmd(e.check)}; ${install}`;
    }
    case 'repo-test': return e.command;
    case 'apm-install': return e.spec ? `apm install ${e.spec} -g -t claude${e.aliasOf ? ` (alias of ${e.aliasOf})` : ''}` : `apm marketplace add ${e.repository}${e.ref ? ` --ref ${e.ref}` : ''}`;
    case 'git-plugin': return `${e.repository} ref ${e.ref}${e.path ? ` path ${e.path}` : ''}${e.commit ? ` commit ${short(e.commit)}` : ' (not staged)'}`;
    case 'hook-asset':
    case 'claude-asset':
    case 'skill-instructions':
      return e.absent ? `${e.source} (missing; nothing copied)` : `${e.files.join(', ') || '(empty)'} -> ${e.destination}`;
    case 'mcp-route': {
      if (e.missing) return 'not in the catalog';
      const d = e.definition || {};
      if (e.transport === 'stdio') return `${d.command.map(shellWord).join(' ')}${d.cwd ? ` (cwd ${d.cwd})` : ''}`;
      if (e.transport === 'http') return `${d.url}`;
      if (e.transport === 'mcpb') return `bundle ${d.mcpb}`;
      return canonicalJson(d);
    }
    case 'mcp-hook': return `${e.id}${e.contentSha256 ? ` sha256 ${short(e.contentSha256)}` : ''}`;
    case 'mcp-bundle':
      if (e.repository) return `${e.repository}${e.ref ? ` ref ${e.ref}` : ''}${e.commit ? ` commit ${short(e.commit)}` : ''}${e.bundles ? ` (${e.bundles.length} bundle${e.bundles.length === 1 ? '' : 's'})` : ''}`;
      return `${e.file} sha256 ${e.sha256 ? short(e.sha256) : '(unpinned)'}${e.pinMismatch ? ' (file does not match its pin)' : ''}`;
    default: return '';
  }
}
const shellWord = (w) => (/^[A-Za-z0-9_@%+=:,./${}-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/**
 * The exact lines a trust prompt, `gojo trust --show` and the non-TTY failure
 * print: what will run (exact argv/spec), where (source and destination) and
 * why (grouped by the command that runs it). With a comparison whose status is
 * `changed`, only the added/changed/removed entries are listed.
 */
export function describe(surface, comparison = null) {
  const ws = surface.workspace;
  const lines = [];
  if (!surface.resolvable) {
    lines.push(`gojo cannot compute what ${ws} would run: ${surface.reasons.join('; ')}`);
    return lines;
  }
  const changed = comparison?.status === 'changed';
  let shown = surface.entries;
  if (changed) {
    const keys = new Set([...comparison.diff.added, ...comparison.diff.changed]);
    shown = surface.entries.filter((e) => keys.has(entryKey(e)));
    lines.push(`${ws} changed since you trusted it${comparison.record?.trustedAt ? ` on ${comparison.record.trustedAt}` : ''}:`);
  } else if (surface.empty) {
    lines.push(`${ws} runs no shared code on this machine.`);
  } else {
    lines.push(`${ws} would make gojo run or install on this machine:`);
  }
  for (const kind of KINDS) {
    const group = shown.filter((e) => e.kind === kind);
    if (!group.length) continue;
    lines.push(`  ${GROUPS[kind].replace('<ws>', ws)}:`);
    for (const e of group) {
      const mark = !changed ? '' : comparison.diff.added.includes(entryKey(e)) ? '+ ' : '~ ';
      lines.push(`    ${mark}${e.id}: ${entryDetail(e)}  [${e.source}]`);
    }
  }
  if (changed && comparison.diff.removed.length) {
    lines.push('  No longer present:');
    for (const key of comparison.diff.removed) lines.push(`    - ${key}`);
  }
  if (!surface.empty) lines.push(`  surface ${surface.digest}`);
  return lines;
}

export const SUMMARY_QUESTION = 'Continue? [Y/n]';

/**
 * The short consent text for `gojo clone`: what the workspace will do, by kind
 * and count, with the first few names. The full list stays one command away.
 */
export function summarizeSurface(surface) {
  const ws = surface.workspace;
  if (!surface.resolvable) return [`gojo cannot compute what ${ws} would run: ${surface.reasons.join('; ')}`];
  const entries = surface.entries.filter(isDigestEntry);
  const of = (...kinds) => entries.filter((e) => kinds.includes(e.kind) && !e.absent && !e.missing);
  const named = (list, label, shown = 3) => {
    const names = list.map((e) => e.id.replace(/^(profile|domain|marketplace):/, ''));
    return `${label}${names.length ? ` (${names.slice(0, shown).join(', ')}${names.length > shown ? ', ...' : ''})` : ''}`;
  };
  const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const lines = [];
  const tools = of('tool');
  const checks = of('profile-check');
  const plugins = of('apm-install', 'git-plugin');
  const routes = of('mcp-route');
  const assets = of('hook-asset', 'claude-asset');
  const gateway = of('mcp-hook', 'mcp-bundle');
  const tests = of('repo-test');
  if (tools.length) lines.push(named(tools, `offer to install ${count(tools.length, 'tool')}`));
  if (checks.length) lines.push(named(checks, `run ${count(checks.length, 'environment check')}`));
  if (plugins.length) lines.push(named(plugins, `install ${count(plugins.length, 'plugin')}`));
  if (routes.length) lines.push(named(routes, `register ${count(routes.length, 'MCP server')}`));
  if (gateway.length) lines.push(`load ${count(gateway.length, 'MCP gateway hook or bundle', 'MCP gateway hooks or bundles')}`);
  if (assets.length) lines.push('copy hooks and Claude settings into .claude/');
  if (tests.length) lines.push(named(tests, `run ${count(tests.length, 'repository test command')} when you finish a task`));
  if (!lines.length) return [`${ws} runs no shared code on this machine.`];
  return ['This workspace will:', ...lines.map((l) => `  - ${l}`), '  (gojo trust --show lists every command; gojo clone --review asks with the full list)'];
}

/** The clone summary answer: empty means yes; anything but y/yes/empty is no. */
export const isYesDefault = (answer) => /^\s*(y(es)?)?\s*$/i.test(String(answer ?? ''));

/** One JSON document for `gojo trust --show --json`. */
export function showDocument(surface, comparison) {
  return {
    schemaVersion: TRUST_SCHEMA_VERSION,
    workspace: surface.workspace,
    status: comparison.status,
    ...(comparison.reason ? { reason: comparison.reason } : {}),
    surfaceDigest: surface.digest,
    recordedDigest: comparison.recordedDigest,
    changed: comparison.status === 'changed',
    entries: surface.entries,
    diff: { added: comparison.diff.added, removed: comparison.diff.removed, changed: comparison.diff.changed },
  };
}

/** `gojo trust --json` / `gojo trust --revoke --json` documents. */
export const recordDocument = (workspace, digest) => ({ workspace, trusted: true, surfaceDigest: digest });
export const revokeDocument = (workspace, revoked) => ({ workspace, revoked });

// ── store I/O ───────────────────────────────────────────────────────────────

export const trustStorePath = (stateDir) => {
  if (!nonEmptyString(stateDir) || !path.isAbsolute(stateDir)) throw inputError('state dir must be an absolute path');
  return path.join(stateDir, TRUST_FILE);
};

/** gojo's state directory rule, for callers outside gojo.mjs (tests, tools). */
export const defaultStateDir = (env = process.env) =>
  env.GOJO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'gojo');

function validateRecord(ws, rec) {
  if (!path.isAbsolute(ws) || path.normalize(ws) !== ws) return 'workspace key is not a normalized absolute path';
  if (!isObject(rec)) return 'record is not an object';
  const allowed = ['surfaceDigest', 'trustedAt', 'trustedBy', 'cliVersion', 'summary', 'entries'];
  for (const key of Object.keys(rec)) if (!allowed.includes(key)) return `unsupported field '${key}'`;
  if (!HEX64.test(String(rec.surfaceDigest))) return 'surfaceDigest is not 64 lowercase hex';
  if (typeof rec.trustedAt !== 'string' || Number.isNaN(Date.parse(rec.trustedAt))) return 'trustedAt is not a timestamp';
  if (!TRUSTED_BY.includes(rec.trustedBy)) return `trustedBy '${rec.trustedBy}' is not one of ${TRUSTED_BY.join('|')}`;
  if (typeof rec.cliVersion !== 'string' || !rec.cliVersion || rec.cliVersion.length > 64) return 'cliVersion is missing';
  if (!Array.isArray(rec.summary) || !rec.summary.every((l) => typeof l === 'string')) return 'summary is not a list of lines';
  if (!Array.isArray(rec.entries) || !rec.entries.every((e) => isObject(e) && KINDS.includes(e.kind) && typeof e.id === 'string')) {
    return 'entries are malformed';
  }
  let digest;
  try { digest = surfaceDigest(rec.entries); } catch { return 'entries are malformed'; }
  if (digest !== rec.surfaceDigest) return 'surfaceDigest does not match its entries';
  return null;
}

/**
 * Read the store. Never throws for store problems: returns
 *   { file, exists, corrupt: <reason>|null, records: {ws: record}, invalid: {ws: reason}, raw }
 * A corrupt store (symlink, not a regular file, foreign owner, group/other
 * writable, oversized, invalid JSON, unsupported schema) yields no records.
 */
export function readTrust({ stateDir }) {
  const file = trustStorePath(stateDir);
  const empty = { file, exists: false, corrupt: null, records: {}, invalid: {}, raw: null };
  let st;
  try { st = fs.lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return empty;
    return { ...empty, exists: true, corrupt: corruptStoreMessage(file, e.code || e.message) };
  }
  const bad = (why) => ({ ...empty, exists: true, corrupt: corruptStoreMessage(file, why) });
  if (st.isSymbolicLink()) return bad('it is a symlink');
  if (!st.isFile()) return bad('it is not a regular file');
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return bad('it is owned by another user');
    if (st.mode & 0o022) return bad(`mode ${(st.mode & 0o777).toString(8)} is writable by others`);
  }
  if (st.size > MAX_STORE_BYTES) return bad('it is too large');
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return bad(`invalid JSON: ${e.message}`); }
  if (!isObject(doc)) return bad('it is not a JSON object');
  if (doc.schemaVersion !== TRUST_SCHEMA_VERSION) return bad(`unsupported schemaVersion ${JSON.stringify(doc.schemaVersion)}`);
  for (const key of Object.keys(doc)) if (!['schemaVersion', 'workspaces'].includes(key)) return bad(`unsupported field '${key}'`);
  if (!isObject(doc.workspaces)) return bad('workspaces is not an object');
  const records = {};
  const invalid = {};
  for (const [ws, rec] of Object.entries(doc.workspaces)) {
    const problem = validateRecord(ws, rec);
    if (problem) invalid[ws] = problem; else records[ws] = rec;
  }
  return { file, exists: true, corrupt: null, records, invalid, raw: doc };
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/** mkdir lock beside the store; a dead same-host owner is reclaimed. */
function withStoreLock(stateDir, fn, { timeoutMs = 15000 } = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = `${trustStorePath(stateDir)}.lock`;
  const owner = path.join(lock, 'owner');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, host: os.hostname() }), { mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = null;
      try { info = JSON.parse(fs.readFileSync(owner, 'utf8')); } catch { /* being written */ }
      if (info?.host === os.hostname() && Number.isInteger(info.pid) && !pidAlive(info.pid)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new TrustError(`${trustStorePath(stateDir)} is locked by ${info ? `pid ${info.pid} on ${info.host}` : 'another gojo process'}; retry, or remove ${lock} if no gojo is running`, 'locked');
      sleepMs(50);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
}

function writeStore(file, doc) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${TRUST_FILE}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(doc, null, 2)}\n`);
    fs.fsyncSync(fd);
  } catch (e) { fs.closeSync(fd); fs.rmSync(tmp, { force: true }); throw e; }
  fs.closeSync(fd);
  try { fs.chmodSync(tmp, 0o600); } catch { /* not supported (Windows) */ }
  try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not supported */ }
}

/** Move a corrupt store (or symlink) aside, without following it, before replacing it. */
function moveAside(file) {
  const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
  fs.renameSync(file, aside);
  return aside;
}

/**
 * Record (accept) the current surface for its workspace. Refuses an
 * unresolvable surface. A corrupt store is replaced only with
 * `replaceCorrupt: true` (bare `gojo trust` after showing the error); it is
 * moved aside first, never deleted. Returns { record, store, movedAside }.
 */
export function recordTrust({ stateDir, surface, trustedBy, cliVersion, replaceCorrupt = false, now = new Date() }) {
  if (!surface || typeof surface !== 'object' || !Array.isArray(surface.entries)) throw inputError('recordTrust needs a computed surface');
  if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
  if (!TRUSTED_BY.includes(trustedBy)) throw inputError(`trustedBy must be one of ${TRUSTED_BY.join('|')}`);
  if (!nonEmptyString(cliVersion) || cliVersion.length > 64) throw inputError('cliVersion is required');
  const ws = canonicalWorkspace(surface.workspace);
  if (ws !== surface.workspace) throw inputError('surface workspace is not canonical');
  const digest = surfaceDigest(surface.entries);
  if (digest !== surface.digest) throw inputError('surface digest does not match its entries');
  return withStoreLock(stateDir, () => {
    const store = readTrust({ stateDir });
    let movedAside = null;
    let doc;
    if (store.corrupt) {
      if (!replaceCorrupt) throw new TrustError(store.corrupt, 'corrupt-store');
      movedAside = moveAside(store.file);
      doc = { schemaVersion: TRUST_SCHEMA_VERSION, workspaces: {} };
    } else {
      // Keep every other row as it is, including malformed ones (evidence; still untrusted).
      doc = store.raw ? { schemaVersion: TRUST_SCHEMA_VERSION, workspaces: { ...store.raw.workspaces } } : { schemaVersion: TRUST_SCHEMA_VERSION, workspaces: {} };
    }
    const record = {
      surfaceDigest: digest,
      trustedAt: now.toISOString(),
      trustedBy,
      cliVersion,
      summary: describe(surface),
      entries: surface.entries.filter(isDigestEntry),
    };
    // One folder has one record: a row in another spelling is the older answer to the same question.
    for (const key of Object.keys(doc.workspaces)) if (sameSpelledFolder(key, ws)) delete doc.workspaces[key];
    doc.workspaces[ws] = record;
    writeStore(store.file, doc);
    return { record, movedAside };
  });
}

/** Delete only this workspace's row. Refuses on a corrupt store. Returns { revoked }. */
export function revokeTrust({ stateDir, workspace }) {
  const ws = canonicalWorkspaceLoose(workspace);
  return withStoreLock(stateDir, () => {
    const store = readTrust({ stateDir });
    if (store.corrupt) throw new TrustError(store.corrupt, 'corrupt-store');
    const keys = Object.keys(store.raw?.workspaces || {}).filter((key) => sameSpelledFolder(key, ws));
    if (!keys.length) return { revoked: false, workspace: ws };
    const workspaces = { ...store.raw.workspaces };
    for (const key of keys) delete workspaces[key];
    writeStore(store.file, { schemaVersion: TRUST_SCHEMA_VERSION, workspaces });
    return { revoked: true, workspace: ws };
  });
}

/** Real path when the directory exists, otherwise the normalized absolute path (revoking a deleted workspace). */
function canonicalWorkspaceLoose(ws) {
  if (typeof ws !== 'string' || !path.isAbsolute(ws) || ws.includes('\0')) throw inputError('workspace must be an absolute path');
  try { return fs.realpathSync(ws); } catch { return path.normalize(ws); }
}

// ── gate predicates and decision ────────────────────────────────────────────

/** Interactive trust needs a real input and output terminal, and never happens in JSON mode. */
export function canPrompt({ stdin = process.stdin, stdout = process.stdout, json = false } = {}) {
  return Boolean(!json && stdin?.isTTY && stdout?.isTTY);
}

/**
 * The pure gate decision. `yes` is accepted only so callers can pass their
 * whole option bag; it never changes the outcome.
 *   proceed  trusted (or empty): run
 *   record   --trust: record the current surface (trustedBy 'flag'), then run
 *   prompt   ask PROMPT_QUESTION after printing describe(); yes -> record 'prompt'
 *   fail     exit 1 before any gated action with `message`
 */
export function gateDecision({ comparison, trustFlag = false, interactive = false, json = false, yes: _yes = false }) {
  const ws = comparison.workspace;
  if (comparison.status === 'trusted') return { action: 'proceed' };
  if (comparison.status === 'unknown') return { action: 'fail', message: unknownMessage(ws, comparison.reason) };
  if (trustFlag) return { action: 'record', trustedBy: 'flag' };
  if (interactive && !json) return { action: 'prompt', question: PROMPT_QUESTION, trustedBy: 'prompt' };
  return { action: 'fail', message: notTrustedMessage(ws) };
}

/** An interactive answer: only y/yes (any case) is consent; empty is No. */
export const isYes = (answer) => /^\s*y(es)?\s*$/i.test(String(answer ?? ''));

// Per-process memo of the digest last allowed for each workspace, so nested
// gates with an unchanged digest are cheap and a change mid-run is caught.
const allowedThisRun = new Map();
export function resetTrustSession() { allowedThisRun.clear(); }

/**
 * The top-level enforcement entry point (async because it may prompt).
 * `ask(lines, question)` is injected by gojo.mjs (readline on the TTY) and
 * must resolve to the raw answer string. `print(line)` writes to stderr.
 * Returns { status, digest, recorded: trustedBy|null }; throws TrustError.
 */
export async function assertTrusted(context, {
  stateDir, cliVersion, trustFlag = false, interactive = false, json = false, ask = null,
  print = (line) => process.stderr.write(`${line}\n`), now = new Date(), sourceAccept = null, consent = 'full',
} = {}) {
  const surface = collectTrustSurface(context);
  const prior = allowedThisRun.get(surface.workspace);
  if (prior && surface.digest === prior) return { status: 'trusted', digest: surface.digest, recorded: null };
  if (prior && surface.digest !== prior) throw new TrustError(changedDuringRunMessage(surface.workspace), 'changed-during-run');
  const store = readTrust({ stateDir });
  const comparison = compareTrust(surface, store);
  const decision = gateDecision({ comparison, trustFlag, interactive: interactive && typeof ask === 'function', json });
  if (decision.action === 'proceed') {
    allowedThisRun.set(surface.workspace, surface.digest);
    return { status: comparison.status, digest: surface.digest, recorded: null };
  }
  if (store.corrupt && decision.action !== 'fail') {
    // Only an explicit bare `gojo trust` may replace a corrupt store, after showing this error.
    throw new TrustError(store.corrupt, 'corrupt-store', { comparison });
  }
  if (!store.corrupt && comparison.status === 'changed' && !trustFlag && typeof sourceAccept === 'function') {
    // Source mode: a change that is byte-identical to the reviewed team branch
    // needs no question. Anything else falls through to the usual gate.
    const verdict = await sourceAccept(surface, comparison);
    if (verdict?.ok) {
      recordTrust({ stateDir, surface, trustedBy: 'source', cliVersion, now });
      allowedThisRun.set(surface.workspace, surface.digest);
      if (!json && verdict.line) print(verdict.line);
      verdict.accepted?.();
      return { status: 'trusted', digest: surface.digest, recorded: 'source' };
    }
    if (verdict?.active && verdict.reason && !json) print(`note: source trust did not apply: ${verdict.reason}`);
  }
  if (store.corrupt) print(`warning: ${store.corrupt}`);
  if (decision.action === 'fail') {
    if (!json) for (const line of describe(surface, comparison)) print(line);
    throw new TrustError(decision.message, comparison.status, { comparison });
  }
  if (decision.action === 'prompt') {
    // `gojo clone` is the consent for first-time content: a short summary with
    // a default of yes. Any later change, and --review, use the full list.
    const brief = consent === 'summary' && comparison.status === 'untrusted';
    const lines = brief ? summarizeSurface(surface) : describe(surface, comparison);
    const answer = await ask(lines, brief ? SUMMARY_QUESTION : decision.question);
    if (!(brief ? isYesDefault(answer) : isYes(answer))) throw new TrustError(declinedMessage(surface.workspace), 'declined', { comparison });
  }
  recordTrust({ stateDir, surface, trustedBy: decision.trustedBy, cliVersion, now });
  allowedThisRun.set(surface.workspace, surface.digest);
  return { status: 'trusted', digest: surface.digest, recorded: decision.trustedBy };
}

/**
 * Record a surface change the running command made itself (add-mcp writing the
 * route the user named). Only valid after this run's gate passed for the same
 * workspace, so content that arrived from elsewhere is never blessed here.
 */
export function recordOwnEdit({ stateDir, surface, cliVersion, now = new Date() }) {
  if (!allowedThisRun.has(surface.workspace)) throw inputError('recordOwnEdit needs the workspace to pass the trust gate first in this run');
  recordTrust({ stateDir, surface, trustedBy: 'command', cliVersion, now });
  allowedThisRun.set(surface.workspace, surface.digest);
  return { status: 'trusted', digest: surface.digest };
}

/**
 * Synchronous re-check for nested execution boundaries (materializing assets,
 * the plugin execute phase, engine launch). Never prompts: a surface that is
 * not covered by the store or that changed since the top-level gate fails.
 */
export function assertStillTrusted(context, { stateDir }) {
  const surface = collectTrustSurface(context);
  const prior = allowedThisRun.get(surface.workspace);
  if (prior && surface.digest === prior) return { status: 'trusted', digest: surface.digest };
  if (prior) throw new TrustError(changedDuringRunMessage(surface.workspace), 'changed-during-run');
  const comparison = compareTrust(surface, readTrust({ stateDir }));
  if (comparison.status === 'trusted') { allowedThisRun.set(surface.workspace, surface.digest); return { status: 'trusted', digest: surface.digest }; }
  if (comparison.status === 'unknown') throw new TrustError(unknownMessage(surface.workspace, comparison.reason), 'unknown', { comparison });
  throw new TrustError(notTrustedMessage(surface.workspace), comparison.status, { comparison });
}

/**
 * gojo finish --apply gate for declared test commands. Never prompts, never
 * records and resolves nothing else: every command about to run must appear,
 * for the same repository path, in this workspace's trust record (what
 * `gojo trust` or a trust prompt accepted). Returns null when all are trusted,
 * otherwise the reason and the untrusted tests.
 */
export function untrustedTestCommands({ stateDir, workspace, tests, secrets = [] }) {
  if (!Array.isArray(tests)) throw inputError('tests must be an array');
  if (!tests.length) return null;
  const ws = canonicalWorkspace(workspace);
  const store = readTrust({ stateDir });
  const redacted = secretList(secrets);
  const wanted = tests.map((t) => ({ path: trimSlashes(t.path), command: redactString(String(t.command).trim(), redacted) }));
  if (store.corrupt) return { reason: store.corrupt, untrusted: wanted };
  const { record, invalid } = storedTrust(store, ws);
  if (invalid) return { reason: `the trust record is malformed: ${invalid}`, untrusted: wanted };
  if (!record) return { reason: 'the workspace has no trust record', untrusted: wanted };
  const accepted = new Set(record.entries.filter((e) => e.kind === 'repo-test').map((e) => `${e.id}\0${e.command}`));
  const untrusted = wanted.filter((t) => !accepted.has(`${t.path}\0${t.command}`));
  return untrusted.length ? { reason: 'a test command is new or changed since the workspace was trusted', untrusted } : null;
}

// ── one-time upgrade migration ──────────────────────────────────────────────

/** Validate the two settings keys gojo.mjs adds to ~/.gojo/settings.json. */
export function migrationSettingsProblems(settings) {
  const problems = [];
  if (settings.trustMigrated !== undefined && typeof settings.trustMigrated !== 'boolean') problems.push('trustMigrated must be true or false');
  if (settings.trustMigrationPending !== undefined) {
    const p = settings.trustMigrationPending;
    if (!Array.isArray(p) || !p.every((x) => typeof x === 'string' && path.isAbsolute(x) && !x.includes('\0'))) {
      problems.push('trustMigrationPending must be a list of absolute paths');
    }
  }
  return problems;
}

/**
 * Which workspaces the migration considers. Before the first run: the
 * registry snapshot plus the legacy `settings.workspace`, taken before any new
 * workspace is registered. Afterwards only the pending ones, never newly
 * registered workspaces.
 */
export function migrationCandidates(settings, registryPaths = []) {
  if (settings.trustMigrated === true) return { firstRun: false, paths: [...new Set(settings.trustMigrationPending || [])] };
  const paths = [...registryPaths];
  if (typeof settings.workspace === 'string') paths.push(settings.workspace);
  return { firstRun: true, paths: [...new Set(paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)))] };
}

/**
 * Record each resolvable candidate once (trustedBy 'migration'). Never
 * blanket-trusts: a candidate whose surface cannot be resolved stays pending
 * with its reason; an existing record (valid, changed or malformed) is never
 * overwritten; a workspace directory that no longer exists is dropped so a
 * later clone at the same path cannot inherit migration trust.
 *
 * candidates: [{ workspace, name, context: () => trustContext }]; `context`
 * may throw (an unresolvable profile) and must not prompt or fetch.
 * Returns { results: [{workspace, name, outcome, reason?, note?, warning?}], pending: [paths] }.
 */
export function migrateExistingWorkspaces({ stateDir, cliVersion, candidates, now = new Date() }) {
  const results = [];
  for (const c of candidates || []) {
    const name = c.name || path.basename(String(c.workspace));
    let ws;
    try { ws = fs.realpathSync(c.workspace); } catch { results.push({ workspace: c.workspace, name, outcome: 'gone', reason: 'the workspace directory no longer exists' }); continue; }
    if (!fs.statSync(ws).isDirectory()) { results.push({ workspace: c.workspace, name, outcome: 'gone', reason: 'not a directory' }); continue; }
    let surface;
    try {
      surface = collectTrustSurface({ ...c.context(), workspace: ws });
    } catch (e) {
      const reason = e?.message || String(e);
      results.push({ workspace: c.workspace, name, outcome: 'pending', reason, warning: migrationPendingWarning(name, reason) });
      continue;
    }
    if (!surface.resolvable) {
      const reason = surface.reasons.join('; ');
      results.push({ workspace: c.workspace, name, outcome: 'pending', reason, warning: migrationPendingWarning(name, reason) });
      continue;
    }
    const store = readTrust({ stateDir });
    if (store.corrupt) {
      results.push({ workspace: c.workspace, name, outcome: 'pending', reason: store.corrupt, warning: migrationPendingWarning(name, 'the trust store is corrupt') });
      continue;
    }
    const stored = storedTrust(store, ws);
    if (stored.record || stored.invalid) {
      results.push({ workspace: c.workspace, name, outcome: 'already-recorded' });
      continue;
    }
    try {
      recordTrust({ stateDir, surface, trustedBy: 'migration', cliVersion, now });
      results.push({ workspace: c.workspace, name, outcome: 'recorded', note: migrationNote(name) });
    } catch (e) {
      const reason = e?.message || String(e);
      results.push({ workspace: c.workspace, name, outcome: 'pending', reason, warning: migrationPendingWarning(name, reason) });
    }
  }
  const pending = results.filter((r) => r.outcome === 'pending').map((r) => r.workspace).sort();
  return { results, pending };
}

/** Settings after a migration pass: the flag is set, pending paths are kept for retry. */
export function nextMigrationSettings(settings, { pending }) {
  const out = { ...settings, trustMigrated: true };
  if (pending.length) out.trustMigrationPending = [...new Set(pending)].sort();
  else delete out.trustMigrationPending;
  return out;
}
