// Read-only configuration: the install root, the .env file next to gojo.mjs,
// the platform, and the default locations gojo uses. Writing .env lives in
// files.mjs; nothing here writes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from '../errors.mjs';
import { readPackageVersion } from '../version.mjs';

/** The install root: the directory holding gojo.mjs, package.json and .env. */
export const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** gojo's version, from package.json at the install root; a broken package exits here. */
export const VERSION = (() => {
  try { return readPackageVersion(HERE); }
  catch (err) {
    if (!(err instanceof UserError)) throw err;
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(err.exitCode);
  }
})();

export const ENV_FILE = path.join(HERE, '.env');

export const EXAMPLE_FILE = path.join(HERE, '.env.example');

export const winNative = process.platform === 'win32';

export const inMsys = Boolean(process.env.MSYSTEM); // Git Bash / MSYS sets this

export function readEnv() {
  const out = {};
  if (!fs.existsSync(ENV_FILE)) return out;
  for (const raw of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  return out;
}

/** Resolve KEY: real environment first, then .env, then default. */
export function cfg(key, def = '') {
  if (process.env[key]) return process.env[key];
  const v = readEnv()[key];
  return v !== undefined && v !== '' ? v : def;
}

/** Compose accepts forward slashes on Windows and avoids backslash escaping. */
export const posixPath = (p) => String(p).replace(/\\/g, '/');

export function hasCmd(cmd, args = ['--version']) {
  return !spawnSync(cmd, args, { stdio: 'ignore' }).error;
}

// Nothing here needs Docker. `gojo setup` prepares the host.
export const stateDir = () => {
  const d = cfg('GOJO_STATE_DIR', path.join(os.homedir(), '.local', 'share', 'gojo'));
  fs.mkdirSync(d, { recursive: true });
  return d;
};

export const DEFAULT_WORKSPACE_NAME = 'gojo';

export const workspaceHome = () => posixPath(cfg('GOJO_WORKSPACE_HOME', path.join(os.homedir(), DEFAULT_WORKSPACE_NAME)));

export const defaultWorkspaceDir = () => {
  const home = workspaceHome();
  const nested = path.join(home, DEFAULT_WORKSPACE_NAME);
  // Keep pre-registry installations at ~/gojo working until they are moved or
  // explicitly registered at another path. New installations use ~/gojo/gojo.
  if (fs.existsSync(path.join(home, 'domain.json')) && !fs.existsSync(path.join(nested, 'domain.json'))) return home;
  return nested;
};

// Layout in the workspace:
//   .gojo/       shared through git: workspace assets, mcp/ gateway sources
//   .claude/     local only (skills, plugins, state) - kept out of git
//   domain.json  shared workspace desired state
//   ~/.gojo.json LOCAL credential store, outside the workspace, mode 0600
export const secretsFile = () => cfg('GOJO_SECRETS_FILE', path.join(os.homedir(), '.gojo.json'));

export const gatewayBase = () => cfg('GOJO_MCP_GATEWAY', `http://127.0.0.1:${cfg('GOJO_MCP_PORT', '3100')}`);

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** POSIX single-quoted shell word: safe inside eval for any byte sequence. */
export const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
