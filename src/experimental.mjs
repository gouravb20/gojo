import { UserError } from './errors.mjs';

/**
 * Frozen core versus experimental features.
 *
 * The stable core (new, init, trust, sync, configure, doctor, status, worktree,
 * repo, mcp, add-mcp, skills, hooks, agents-md, workspaces) changes only through
 * the deprecation policy. Everything listed here is outside it. Each feature has
 * a key that a layer of configuration can switch on or off.
 *
 * Pure module: callers pass in the already-read layers, nothing here touches the
 * filesystem, the environment or the process, so it is trivially unit-testable.
 */

/** Canonical list. Order is the order help and doctor should present them in. */
export const EXPERIMENTAL_FEATURES = Object.freeze([
  Object.freeze({ key: 'tasks', display: 'task', summary: 'the task system and the tasks repository phase of sync' }),
  Object.freeze({ key: 'adoption', display: 'adoption', summary: 'folder adoption (wiki, artifacts, task repo over existing files) and its sync phase' }),
  Object.freeze({ key: 'publish', display: 'publish', summary: 'sharing a workspace as a Git superproject' }),
  Object.freeze({ key: 'herdr', display: 'herdr', summary: 'the herdr integration and --herdr' }),
  Object.freeze({ key: 'artifacts', display: 'artifacts', summary: 'artifacts mounted as a Git submodule' }),
  Object.freeze({ key: 'orca', display: 'orca', summary: 'the orca integration' }),
  Object.freeze({ key: 'foreach', display: 'foreach', summary: 'running a command in every repository' }),
]);

export const EXPERIMENTAL_KEYS = Object.freeze(EXPERIMENTAL_FEATURES.map((feature) => feature.key));

/**
 * Layers from strongest to weakest. A key takes its value from the first layer
 * that names it. `default` is the built-in layer: everything enabled, so a
 * workspace with no configuration behaves exactly as before the mechanism.
 */
export const EXPERIMENTAL_LAYERS = Object.freeze([
  'flag', // --experimental tasks,publish
  'env', // GOJO_EXPERIMENTAL=tasks,publish
  'domainLocal', // domain.local.json  experimental.<key>
  'settings', // machine settings   experimental.<key>
  'domain', // domain.json        experimental.<key>
  'profile', // profile gojo.json  experimental.<key>
  'default',
]);

export const DEFAULT_ENABLED = true;

const KEY_SET = new Set(EXPERIMENTAL_KEYS);

export function isExperimentalKey(name) {
  return typeof name === 'string' && KEY_SET.has(name);
}

/** Throw a UserError naming the valid keys unless `name` is a feature key. */
export function assertExperimentalKey(name, where = 'experimental feature') {
  if (!isExperimentalKey(name)) {
    throw new UserError(`unknown ${where} ${JSON.stringify(String(name))}; valid features: ${EXPERIMENTAL_KEYS.join(', ')}`);
  }
  return name;
}

/**
 * Parse a comma-separated enable list (`--experimental` or GOJO_EXPERIMENTAL)
 * into the keys it names. An empty value names nothing. The list only enables:
 * keys it does not name keep the value they get from the other layers.
 */
export function parseExperimentalList(value, where = '--experimental') {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'string') throw new UserError(`${where} must be a comma-separated list of features`);
  const keys = [];
  for (const raw of value.split(',')) {
    const name = raw.trim();
    if (!name) continue;
    assertExperimentalKey(name, `feature in ${where}`);
    if (!keys.includes(name)) keys.push(name);
  }
  return keys;
}

/**
 * Validate a configuration block (`experimental` in domain.json,
 * domain.local.json, machine settings or the profile gojo.json) and return it as
 * a plain { key: boolean } object. Unknown keys and non-boolean values are
 * rejected, naming the source so the error points at the file to fix.
 */
export function validateExperimentalBlock(block, where = 'experimental') {
  if (block === undefined || block === null) return {};
  if (typeof block !== 'object' || Array.isArray(block)) {
    throw new UserError(`${where} must be an object of feature: true|false`);
  }
  const out = {};
  for (const [name, value] of Object.entries(block)) {
    assertExperimentalKey(name, `feature in ${where}`);
    if (typeof value !== 'boolean') {
      throw new UserError(`${where}.${name} must be true or false, got ${JSON.stringify(value)}`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * Resolve every feature. `layers` may carry any of:
 *   flag, env       raw strings (comma-separated enable lists)
 *   domainLocal, settings, domain, profile
 *                   the raw `experimental` object of that layer
 * Missing layers are skipped. All input is validated before anything is
 * returned, so a bad value fails the command before side effects.
 *
 * Returns { features: { <key>: { enabled, source } }, enabled(key), source(key),
 * enabledKeys(), disabledKeys() }.
 */
export function resolveExperimental(layers = {}) {
  const lists = {
    flag: parseExperimentalList(layers.flag, '--experimental'),
    env: parseExperimentalList(layers.env, 'GOJO_EXPERIMENTAL'),
  };
  const blocks = {
    domainLocal: validateExperimentalBlock(layers.domainLocal, 'domain.local.json experimental'),
    settings: validateExperimentalBlock(layers.settings, 'settings experimental'),
    domain: validateExperimentalBlock(layers.domain, 'domain.json experimental'),
    profile: validateExperimentalBlock(layers.profile, 'profile gojo.json experimental'),
  };
  const features = {};
  for (const key of EXPERIMENTAL_KEYS) {
    let resolved = { enabled: DEFAULT_ENABLED, source: 'default' };
    for (const layer of EXPERIMENTAL_LAYERS) {
      if (layer === 'flag' || layer === 'env') {
        if (lists[layer].includes(key)) { resolved = { enabled: true, source: layer }; break; }
      } else if (layer !== 'default' && Object.hasOwn(blocks[layer], key)) {
        resolved = { enabled: blocks[layer][key], source: layer };
        break;
      }
    }
    features[key] = Object.freeze(resolved);
  }
  const lookup = (key) => features[assertExperimentalKey(key)];
  return Object.freeze({
    features: Object.freeze(features),
    enabled: (key) => lookup(key).enabled,
    source: (key) => lookup(key).source,
    enabledKeys: () => EXPERIMENTAL_KEYS.filter((key) => features[key].enabled),
    disabledKeys: () => EXPERIMENTAL_KEYS.filter((key) => !features[key].enabled),
  });
}

/** The exit-1 message for a command whose feature is disabled. */
export function disabledMessage(key, profileName = '') {
  const feature = EXPERIMENTAL_FEATURES.find((entry) => entry.key === assertExperimentalKey(key));
  const where = profileName ? `this workspace (profile ${profileName})` : 'this workspace';
  return `gojo ${feature.display} is experimental and disabled in ${where}; enable for yourself: gojo settings set experimental.${key} true`;
}

/** Throw the disabled-feature UserError unless `key` is enabled in `resolution`. */
export function requireExperimental(resolution, key, { profile = '' } = {}) {
  if (!resolution.enabled(key)) throw new UserError(disabledMessage(key, profile));
  return true;
}

/** The warning for an enabled experimental feature. */
export function enabledWarning(key) {
  return `experimental feature ${assertExperimentalKey(key)} is enabled; it is not part of the stable core`;
}

/**
 * Warn-once helper for commands and doctor. Each warner keeps its own memory,
 * so one process (or one test) can create as many as it needs.
 *
 *   const warner = createExperimentalWarner((text) => warn(text));
 *   warner.warn('tasks');        // prints once
 *   warner.warn('tasks');        // silent
 *
 * `warn(key)` returns true when it printed. Callers decide when an enabled
 * feature is worth a warning (for example only when it was enabled explicitly
 * rather than by the built-in default).
 */
export function createExperimentalWarner(emit) {
  if (typeof emit !== 'function') throw new TypeError('createExperimentalWarner needs an emit function');
  const seen = new Set();
  return {
    warn(key) {
      const text = enabledWarning(key);
      if (seen.has(key)) return false;
      seen.add(key);
      emit(text);
      return true;
    },
    warned: () => [...seen],
  };
}

/**
 * For `gojo settings set experimental.<key> <value>`: split the dotted setting
 * path, validate the key and coerce the value. Returns { key, value } or null
 * when `settingPath` is not an experimental setting.
 */
export function parseExperimentalSetting(settingPath, rawValue) {
  const match = /^experimental\.(.+)$/.exec(String(settingPath));
  if (!match) return null;
  const key = assertExperimentalKey(match[1], 'experimental setting');
  const text = String(rawValue).trim().toLowerCase();
  if (text !== 'true' && text !== 'false') {
    throw new UserError(`experimental.${key} must be true or false, got ${JSON.stringify(String(rawValue))}`);
  }
  return { key, value: text === 'true' };
}
