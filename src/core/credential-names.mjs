// Which credential names an MCP route uses, and which of them the console may
// set. Pure: no imports, no I/O, and no function here returns or prints a
// stored value (callers pass the store in; rows only say whether a value is set).
//
// The deny-list exists because `gojo run` exports every stored value into a
// child's environment (secretEnv): a console write must never plant a name that
// changes how a shell, an interpreter, Git, SSH, TLS, a proxy or gojo itself
// behaves. mcp/engine.py mirrors CONSOLE_ENV_DENY; a test asserts they agree.
//
// The placement rule (plan C9(a), C12, C17, C20) exists because a console
// session is not user-equivalent: any holder of the gateway token can open one.
// The console may set a name only when every reference to it is a plain value
// slot, where a chosen value cannot pick a program, a file, a host or an option.

/**
 * The gateway's scrubbed environment: operating-system basics, proxy and CA
 * settings. src/mcp/control.mjs re-exports it (scrubbedGatewayEnv) and every
 * name here is also on the console deny-list.
 */
export const GATEWAY_ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ',
  'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'PYTHONDONTWRITEBYTECODE']);

/** A name the console accepts at all (the deny-list and the catalog still apply). */
export const CREDENTIAL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// Same rule as ENV_NAME_RE in core/env.mjs; kept here so this module imports nothing.
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DENY_EXACT = [
  // the plan
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ', 'PWD', 'IFS',
  'ENV', 'BASH_ENV', 'ZDOTDIR', 'PROMPT_COMMAND', 'EDITOR', 'VISUAL', 'PAGER',
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS',
  'PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PYTHONINSPECT', 'PYTHONUSERBASE',
  'PERL5LIB', 'PERL5OPT', 'PERLLIB', 'RUBYOPT', 'RUBYLIB',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'CLASSPATH',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  // C9(e) / C12: security-review's list
  // libc, loader and resolver
  'GCONV_PATH', 'LOCPATH', 'NLSPATH', 'GLIBC_TUNABLES', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'RESOLV_HOST_CONF', 'LANGUAGE',
  // shells
  'PS1', 'PS2', 'PS3', 'PS4', 'SHELLOPTS', 'BASHOPTS', 'CDPATH', 'INPUTRC', 'FPATH', 'HISTFILE', 'GLOBIGNORE', 'FCEDIT',
  // terminal and desktop
  'TERMINFO', 'TERMINFO_DIRS', 'LESSOPEN', 'LESSCLOSE', 'MANPAGER', 'MANOPT', 'BROWSER', 'SUDO_ASKPASS',
  'DBUS_SESSION_BUS_ADDRESS', 'GNUPGHOME', 'SSLKEYLOGFILE',
  // cloud and containers
  'KUBECONFIG', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CA_BUNDLE', 'AZURE_CONFIG_DIR', 'AZURE_EXTENSION_DIR',
  'GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
  'CURL_HOME', 'WGETRC',
  // Go, Rust, JVM
  'GOFLAGS', 'GOPROXY', 'GOSUMDB', 'GONOSUMDB', 'GONOSUMCHECK', 'GONOPROXY', 'GOINSECURE', 'GOPRIVATE', 'GOTOOLCHAIN', 'GOENV',
  'GOROOT', 'GOPATH', 'GOBIN',
  'RUSTC', 'RUSTC_WRAPPER', 'RUSTFLAGS', 'RUSTDOCFLAGS',
  'JAVA_HOME', 'JAVA_OPTS', 'MAVEN_OPTS', 'GRADLE_OPTS', 'GRADLE_USER_HOME', 'MAVEN_ARGS', 'M2_HOME', 'MAVEN_HOME',
  // Windows
  'PSModulePath', 'PSExecutionPolicyPreference', '__COMPAT_LAYER',
];

/**
 * The console deny-list, matched case-insensitively (C4: Windows environment
 * names are case-insensitive, so `path` or `ld_preload` must be refused too):
 * - `names`: the exact names plus every GATEWAY_ENV_ALLOW name (sorted, unique);
 * - `anyCase`: the proxy names the plan singles out (already in `names`);
 * - `prefixes` and `suffixes` (C9(e), C12).
 */
export const CONSOLE_ENV_DENY = Object.freeze({
  names: Object.freeze([...new Set([...DENY_EXACT, ...GATEWAY_ENV_ALLOW])].sort()),
  anyCase: Object.freeze(['ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']),
  prefixes: Object.freeze(['LD_', 'DYLD_', 'GIT_', 'SSH_', 'GOJO_', 'CLAUDE_', 'CODEX_', 'ANTHROPIC_', 'XDG_', 'LC_',
    'npm_config_', 'NPM_CONFIG_', 'UV_', 'PIP_',
    'NODE_', 'PYTHON', 'PERL', 'RUBY', 'BUNDLE_', 'GEM_', 'DOTNET_', 'CORECLR_', 'COR_', 'COMPLUS_', 'COREHOST_', 'CLOUDSDK_',
    'COREPACK_', 'YARN_', 'PNPM_', 'BUN_', 'DENO_', 'CARGO_', 'RUSTUP_', 'PIPX_', 'POETRY_', 'CONDA_', 'ELECTRON_', 'OPENSSL_',
    'BASH_', 'ZSH_', 'GCM_', 'GLIBC_', 'MALLOC_', 'PUPPETEER_', 'PLAYWRIGHT_']),
  suffixes: Object.freeze(['_PROXY', '_OPTS', '_OPTIONS', '_ASKPASS', '_PAGER', '_EDITOR', '_BROWSER', '_PRELOAD']),
});
// The same lists under the names engine.py's mirror uses (tests compare them).
export const DENIED_CREDENTIAL_NAMES = new Set(CONSOLE_ENV_DENY.names);
export const DENIED_CREDENTIAL_NAMES_ANY_CASE = new Set(CONSOLE_ENV_DENY.anyCase);
export const DENIED_CREDENTIAL_PREFIXES = CONSOLE_ENV_DENY.prefixes;
export const DENIED_CREDENTIAL_SUFFIXES = CONSOLE_ENV_DENY.suffixes;

const DENIED_NAMES = new Set(CONSOLE_ENV_DENY.names.map((n) => n.toUpperCase()));
const DENIED_PREFIXES = [...new Set(CONSOLE_ENV_DENY.prefixes.map((p) => p.toUpperCase()))];
const DENIED_SUFFIXES = CONSOLE_ENV_DENY.suffixes.map((s) => s.toUpperCase());

/** True when the console must refuse `name` (any case). A non-string is refused. */
export function isDeniedCredentialName(name) {
  if (typeof name !== 'string') return true;
  const upper = name.toUpperCase();
  return DENIED_NAMES.has(upper) || DENIED_PREFIXES.some((p) => upper.startsWith(p)) || DENIED_SUFFIXES.some((s) => upper.endsWith(s));
}

/** Credential names a set of routes uses: requiredEnv plus every ${VAR} in their definitions. */
export function routeCredentialNames(names, cat) {
  const out = new Set();
  for (const n of names) {
    const def = cat[n];
    if (!def) continue;
    for (const v of def.requiredEnv || []) out.add(v);
    for (const m of JSON.stringify(def).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)) out.add(m[1]);
  }
  return [...out].filter((v) => VAR_NAME_RE.test(v) && !GATEWAY_ENV_ALLOW.has(v)).sort();
}

// ── placement (C9(a), C12, C17, C20) ────────────────────────────────────────
// The engine expands ${VAR} / ${VAR:-default} in every string value of a route
// (expand_env, _ENV_REFERENCE) and ${user_config.key} in a bundle's
// server.mcp_config (_SUBST). These are the same patterns.
const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g;
const BUNDLE_REF = /\$\{([^}]+)\}/g;
const SAFE = 0;
const BUNDLE_UNKNOWN = 1;
const UNSAFE = 2;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refsIn = (text, re = ENV_REF) => (typeof text === 'string' ? [...text.matchAll(re)].map((m) => ({ name: m[1], at: m.index })) : []);

// C20(a): no argv element is a value slot, after a credential flag or not. On
// Windows `npx`, `npm`, `pnpm` and `yarn` resolve to .cmd shims and cmd.exe
// parses the command line again, so `x&calc.exe` or `%VAR%` in any argument
// runs or leaks; a shell wrapper (`sh -c "--token=${X} ..."`) does the same on
// every platform. A catalog that passes a credential as an argument is set in a
// terminal (gojo add-mcp).

// C20(b): a key that names a location or a program (a URL, host, path, command,
// configuration, ...) is not a value slot: requiredEnv names, env keys,
// user_config keys and tool_defaults argument keys are split into words (on
// _ - . and camelCase) and compared word by word, so JIRA_URL, MCP_SHELL_COMMAND
// or a tool_defaults `url` are terminal-only while SQLSERVER_* is not.
const LOCATION_WORDS = new Set(['file', 'path', 'dir', 'directory', 'folder', 'url', 'uri', 'host', 'hostname', 'endpoint', 'server',
  'domain', 'addr', 'address', 'socket', 'port', 'cmd', 'command', 'exec', 'exe', 'executable', 'bin', 'binary', 'shell', 'helper',
  'program', 'script', 'plugin', 'module', 'lib', 'library', 'hook', 'webhook', 'callback', 'redirect', 'config', 'store', 'cert',
  'proxy', 'proxies', 'registry', 'index', 'authority', 'provider', 'issuer',
  // C25: a host component (ZENDESK_SUBDOMAIN builds https://<value>.zendesk.com).
  'subdomain']);
// C24: words that name a location only at the END of a name (OPENAI_API_BASE,
// SOMETOOL_HOME, DATA_ROOT), so KNOWLEDGE_BASE_ID or VAULT_ROOT_TOKEN stay settable.
// C25: the same for a host component (ATLASSIAN_SITE, SERVICENOW_INSTANCE,
// SNOWFLAKE_ACCOUNT); SITE_TOKEN, INSTANCE_KEY and ACCOUNT_ID stay settable.
const LAST_LOCATION_WORDS = new Set(['base', 'origin', 'home', 'root', 'site', 'instance', 'account']);
const nameWords = (name) => String(name)
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  .split(/[\s_.-]+/).filter(Boolean).map((w) => w.toLowerCase());
// A plural counts as its singular: -s (FILES), -es (ADDRESSES), -ies (REGISTRIES).
// Run-together names (JIRAURL) cannot be split: a documented residual.
const wordForms = (w) => (w.length <= 3 || !w.endsWith('s') ? [w]
  : [w, w.slice(0, -1), ...(w.endsWith('es') ? [w.slice(0, -2)] : []), ...(w.endsWith('ies') ? [`${w.slice(0, -3)}y`] : [])]);
const inWords = (set, w) => wordForms(w).some((form) => set.has(form));
const isLocationName = (name) => {
  const words = nameWords(name);
  return words.some((w) => inWords(LOCATION_WORDS, w)) || (words.length > 0 && inWords(LAST_LOCATION_WORDS, words[words.length - 1]));
};
// C24: environment names whose value is a file path although no word says so.
const PATH_VALUE_NAMES = new Set(['GOOGLE_APPLICATION_CREDENTIALS']);
const isPathValueName = (name) => PATH_VALUE_NAMES.has(String(name).toUpperCase());

// Headers that choose where a request goes (or what the upstream thinks it is).
const ROUTING_HEADER = /^(host|:authority|forwarded|x-host|x-rewrite-url|x-forwarded-.*|x-original-.*)$/i;

// Anything between "scheme://" and the first "/", "?" or "#" is the authority.
const URL_AUTHORITY = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/;

/** An environment key whose value may be a credential (the deny-list, C20(b) and C24 apply). */
const valueEnvKey = (key) => CREDENTIAL_NAME_RE.test(key) && !isDeniedCredentialName(key) && !isLocationName(key) && !isPathValueName(key);

/** Where a bundle's manifest puts ${user_config.<key>}: SAFE / BUNDLE_UNKNOWN / UNSAFE. */
function bundleKeyPlacement(manifest, key) {
  if (!isObject(manifest) || !isObject(manifest.server)) return BUNDLE_UNKNOWN;
  const spec = isObject(manifest.user_config) && Object.hasOwn(manifest.user_config, key) ? manifest.user_config[key] : undefined;
  if (!isObject(spec) || spec.type === 'file' || spec.type === 'directory') return UNSAFE;
  const ref = `user_config.${key}`;
  let rank = SAFE;
  const hits = (text) => refsIn(text, BUNDLE_REF).some((r) => r.name === ref);
  const anywhere = (value) => (typeof value === 'string' ? hits(value)
    : Array.isArray(value) ? value.some(anywhere)
      : isObject(value) ? Object.entries(value).some(([k, v]) => hits(k) || anywhere(v)) : false);
  const config = manifest.server.mcp_config;
  if (config === undefined || config === null) return rank; // a uv bundle: user_config goes nowhere
  if (!isObject(config)) return UNSAFE;
  const overrides = isObject(config.platform_overrides) ? Object.values(config.platform_overrides) : [];
  for (const part of [config, ...overrides]) {
    if (!isObject(part)) { if (anywhere(part)) rank = UNSAFE; continue; }
    for (const [k, v] of Object.entries(part)) {
      if (k === 'platform_overrides' && part === config) continue;
      if (hits(k)) rank = UNSAFE;
      if (k === 'env' && isObject(v)) {
        for (const [name, value] of Object.entries(v)) {
          if (hits(name)) rank = UNSAFE;
          if (anywhere(value) && !(typeof value === 'string' && valueEnvKey(name))) rank = UNSAFE;
        }
      } else if (anywhere(v)) {
        rank = UNSAFE; // command, args (C20(a)), cwd, or anything else
      }
    }
  }
  return rank;
}

/**
 * Every ${VAR} reference in one route, ranked SAFE / BUNDLE_UNKNOWN / UNSAFE
 * (worst wins per name). A requiredEnv name is exported under its own name, so
 * it is SAFE unless the name itself names a location or program (C20(b)).
 */
function routePlacement(def, bundleManifest, route) {
  const rank = new Map();
  const mark = (name, r) => rank.set(name, Math.max(rank.get(name) ?? SAFE, r));
  const markRefs = (text, r) => { for (const { name } of refsIn(text)) mark(name, r); };
  const markDeep = (value, r) => {
    if (typeof value === 'string') markRefs(value, r);
    else if (Array.isArray(value)) value.forEach((v) => markDeep(v, r));
    else if (isObject(value)) for (const [k, v] of Object.entries(value)) { markRefs(k, UNSAFE); markDeep(v, r); }
  };
  // tool_defaults arguments: a value is SAFE unless a key on its path names a location or program
  const markArgs = (value, r) => {
    if (typeof value === 'string') markRefs(value, r);
    else if (Array.isArray(value)) value.forEach((v) => markArgs(v, r));
    else if (isObject(value)) for (const [k, v] of Object.entries(value)) { markRefs(k, UNSAFE); markArgs(v, isLocationName(k) ? UNSAFE : r); }
  };
  if (!isObject(def)) return rank;
  let manifest;
  const bundle = () => {
    if (manifest === undefined) {
      try { manifest = typeof bundleManifest === 'function' ? bundleManifest(route, def) ?? null : null; } catch { manifest = null; }
    }
    return manifest;
  };
  for (const [key, value] of Object.entries(def)) {
    markRefs(key, UNSAFE);
    if (key === 'requiredEnv' && Array.isArray(value)) {
      for (const v of value) {
        if (typeof v === 'string' && VAR_NAME_RE.test(v)) mark(v, isLocationName(v) || isPathValueName(v) ? UNSAFE : SAFE);
        else markDeep(v, UNSAFE);
      }
    } else if (key === 'env' && isObject(value)) {
      for (const [name, v] of Object.entries(value)) {
        markRefs(name, UNSAFE);
        markDeep(v, typeof v === 'string' && valueEnvKey(name) ? SAFE : UNSAFE);
      }
    } else if (key === 'headers' && isObject(value)) {
      for (const [name, v] of Object.entries(value)) {
        markRefs(name, UNSAFE);
        markDeep(v, typeof v === 'string' && !ROUTING_HEADER.test(name) ? SAFE : UNSAFE);
      }
    } else if (key === 'url' && typeof value === 'string') {
      const authority = URL_AUTHORITY.exec(value);
      for (const r of refsIn(value)) mark(r.name, authority && r.at >= authority[0].length ? SAFE : UNSAFE);
    } else if (key === 'tool_defaults' && isObject(value)) {
      for (const [tool, args] of Object.entries(value)) { markRefs(tool, UNSAFE); markArgs(args, SAFE); }
    } else if (key === 'user_config' && isObject(value)) {
      for (const [k, v] of Object.entries(value)) {
        markRefs(k, UNSAFE);
        if (typeof v !== 'string' || isLocationName(k)) { markDeep(v, UNSAFE); continue; }
        const refs = refsIn(v);
        if (!refs.length) continue;
        const placed = bundleKeyPlacement(bundle(), k);
        for (const r of refs) mark(r.name, placed);
      }
    } else {
      markDeep(value, UNSAFE); // command (all of argv, C20(a)), cwd, mcpb, sha256, auth, allow_tools, auto_init, ...
    }
  }
  return rank;
}

const requiredOf = (def) => new Set(Array.isArray(def?.requiredEnv) ? def.requiredEnv : []);
const byName = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Every credential name of this catalog the console could show:
 * Map<name, { required, routes, settable, reason }> in name order. Denied names
 * and names CREDENTIAL_NAME_RE rejects are left out (C7, C13: they get no row;
 * a required one stays in `missing`).
 * - `required`: any route lists the name in requiredEnv.
 * - `routes`: every route that uses it, sorted.
 * - `settable` / `reason` (C8, C9(a), C12, C13, C17), reason null when settable,
 *   else the first that applies of:
 *     'unsafe_slot'    a reference outside a value slot, in ANY route of the
 *                      catalog (workspaces of one environment share its routes);
 *     'not_selected'   no route in `selected` uses it;
 *     'bundle_unknown' a selected mcpb route passes it through user_config and
 *                      `bundleManifest(route, def)` returned no manifest.
 * Options: `selected` (route names; default every route), `bundleManifest`
 * ((route, def) => parsed bundle manifest or null; default none, so a name that
 * reaches a bundle through user_config is bundle_unknown).
 * settableCredentialNames is the gate: the same map with the settable entries only.
 */
export function credentialNameStatus(cat, { selected, bundleManifest } = {}) {
  const routes = Object.keys(cat || {}).sort();
  const chosen = selected === undefined ? new Set(routes) : new Set(selected);
  const found = new Map();
  for (const route of routes) {
    const def = cat[route];
    const required = requiredOf(def);
    const names = routeCredentialNames([route], cat).filter((n) => CREDENTIAL_NAME_RE.test(n) && !isDeniedCredentialName(n));
    if (!names.length) continue;
    const ranks = routePlacement(def, bundleManifest, route);
    for (const name of names) {
      const e = found.get(name) || { required: false, routes: [], unsafe: false, unknown: false, picked: false };
      e.required = e.required || required.has(name);
      e.routes.push(route);
      // A name the scan never saw in a value (e.g. only inside a JSON key) is unsafe.
      const rank = ranks.has(name) ? ranks.get(name) : UNSAFE;
      if (rank === UNSAFE) e.unsafe = true;
      if (chosen.has(route)) {
        e.picked = true;
        if (rank === BUNDLE_UNKNOWN) e.unknown = true; // an unselected bundle may never be on this machine
      }
      found.set(name, e);
    }
  }
  return new Map([...found].sort(byName).map(([name, e]) => {
    const reason = e.unsafe ? 'unsafe_slot' : !e.picked ? 'not_selected' : e.unknown ? 'bundle_unknown' : null;
    return [name, { required: e.required, routes: e.routes, settable: reason === null, reason }];
  }));
}

/**
 * The names the console may set: credentialNameStatus(cat, options) without
 * the entries that are not settable. Without options every route counts as
 * selected and no bundle manifest is known, so it fails closed.
 */
export function settableCredentialNames(cat, options = {}) {
  return new Map([...credentialNameStatus(cat, options)].filter(([, e]) => e.settable));
}

/**
 * The console's variable rows for one route, sorted by name:
 * [{ name, required (this route's requiredEnv), stored (a non-empty string in
 * `store`), used_by (every route in the catalog that uses the name), settable,
 * reason }] with settable/reason from credentialNameStatus(cat, options), or
 * from `options.status` when the caller already computed that map.
 * Denied names get no row. `store` is read for presence only.
 */
export function routeEnvRows(route, cat, store = {}, options = {}) {
  if (!cat || !Object.hasOwn(cat, route)) return [];
  const known = options.status instanceof Map ? options.status : credentialNameStatus(cat, options);
  const required = requiredOf(cat[route]);
  return routeCredentialNames([route], cat)
    .filter((name) => known.has(name))
    .map((name) => {
      const e = known.get(name);
      return {
        name,
        required: required.has(name),
        stored: typeof store?.[name] === 'string' && store[name].length > 0,
        used_by: [...e.routes],
        settable: e.settable,
        reason: e.reason,
      };
    });
}

export const CREDENTIAL_VALUE_MAX = 8192;

// C9(d): every C0 control (tab included), DEL, C1 controls, U+2028 and U+2029.
const CONTROL_CHAR = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
// What Python's str.isspace() accepts once controls are gone (String#trim also
// strips U+FEFF; the engine does not, so neither does this).
const ONLY_SPACE = /^[\u0020\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+$/;

/**
 * Null when `v` may be stored, else why not (never echoing the value): a string
 * of 1..8192 characters (code points, as Python counts them) with no control
 * character (C0 incl. tab, DEL, C1), no U+2028/U+2029, no unpaired surrogate,
 * no "${" (C11(a)), and not whitespace only. An empty string is not "clear".
 */
export function validateCredentialValue(v) {
  if (typeof v !== 'string') return 'the value must be a string';
  if (v.length === 0) return 'the value is empty (clear removes a variable)';
  if (v.length > CREDENTIAL_VALUE_MAX) {
    let points = 0;
    for (const _ of v) { if (++points > CREDENTIAL_VALUE_MAX) return `the value is longer than ${CREDENTIAL_VALUE_MAX} characters`; }
  }
  if (CONTROL_CHAR.test(v)) return 'the value contains a control character (tab, newline, NUL and the like) or a line or paragraph separator';
  if (LONE_SURROGATE.test(v)) return 'the value contains an unpaired surrogate (it is not valid Unicode text)';
  if (v.includes('${')) return 'the value contains "${", which the gateway would read as a variable reference';
  if (ONLY_SPACE.test(v)) return 'the value is only whitespace';
  return null;
}
