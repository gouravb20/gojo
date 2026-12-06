#!/usr/bin/env node
// gojo — declarative agent-workspace CLI.
//
// No dependencies: Node 18+ built-ins only. Runs on macOS, Linux, WSL2 and
// native Windows. Docker/Orca image packaging is intentionally not bundled.

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { UserError, describeFatal } from './src/errors.mjs';
import { readPackageVersion } from './src/version.mjs';
import { gitmodulesNamesForPaths, undeclaredGitlinks } from './src/superproject.mjs';
import { adoptionLeftovers, copyLocalInto, countLocalFiles, isAdoptableFolder, isSymlinkedFolder, preflightLocalFolder, removeQuietly, siblingPath, swapIn } from './src/adopt.mjs';
import { sshHostsOf, probeSshHost, sshProblemText } from './src/ssh.mjs';
import { workspaceIdentity, currentUsername, normalizeUsername, platformName } from './src/identity.mjs';
import { inspectBranches, selectWorkspaceBranch } from './src/branches.mjs';
import { loadWorktreePolicy, resolveContextRoot, taskDirectoryName } from './src/worktrees/policy.mjs';
import * as agent from './src/agent.mjs';
import { createLifecycleWorktree, ensureActiveContext, markerPath } from './src/worktrees/lifecycle.mjs';
import { formatUpdateRow, needsAttention, updateMainClone } from './src/repo-update.mjs';
import {
  TrustError, assertTrusted, assertStillTrusted, canPrompt, collectTrustSurface,
  compareTrust, describe, showDocument, recordDocument, revokeDocument,
  recordedMessage, revokedMessage, notRecordedMessage, unknownMessage,
  resumeChangedMessage, recordTrust, recordOwnEdit, revokeTrust, readTrust,
  migrationCandidates, migrateExistingWorkspaces, nextMigrationSettings,
  migrationSettingsProblems, migrationPendingWarning,
} from './src/trust.mjs';
import { bundleSourceProblems, declaredBundleSources, bundleCacheRoot, bundleSourceSynced, syncBundleSources, bundleSearchPath, maskRepository } from './src/mcpb-sources.mjs';
import { activateWorkspace, findWorkspace, registerWorkspace, removeWorkspace, validateWorkspaceRegistry, workspaceContaining, workspaceEntries } from './src/workspaces.mjs';
import {
  INCOMPLETE_SETUP_IGNORE, INCOMPLETE_SETUP_RELATIVE, assertCopyTreeMissing,
  assertDomainMatchesIncompleteSetup, armPendingRecovery, clearPendingRecovery,
  copyTreeMissing, installPendingRecoveryHint, pendingRecoveryCommand,
  physicalChildPath, readIncompleteSetup, removeIncompleteSetup, resolveResumeCreationOptions,
  resumeCommand, tryReadIncompleteSetup, writeIncompleteSetup,
} from './src/new-setup.mjs';

process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = (() => {
  try { return readPackageVersion(HERE); }
  catch (err) {
    if (!(err instanceof UserError)) throw err;
    process.stderr.write(`error: ${err.message}\n`);
    process.exit(err.exitCode);
  }
})();
const ENV_FILE = path.join(HERE, '.env');
const EXAMPLE_FILE = path.join(HERE, '.env.example');

const say = (m) => process.stdout.write(`==> ${m}\n`);
const note = (m) => process.stdout.write(`  ${m}\n`);
let quietWarnings = false; // gojo hook: stderr stays empty so a hook never adds noise
const warn = (m) => { if (!quietWarnings) process.stderr.write(`warning: ${m}\n`); };
let softErrors = false;
let invocationOptions = {};
const preparedPluginSurfaces = new Map();
const fail = (m, code = 1) => {
  if (softErrors) throw new UserError(m, { exitCode: code });
  process.stderr.write(`error: ${m}\n`);
  process.exit(code);
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ── platform ────────────────────────────────────────────────────────────────
const winNative = process.platform === 'win32';
const inMsys = Boolean(process.env.MSYSTEM); // Git Bash / MSYS sets this

// ── .env ────────────────────────────────────────────────────────────────────
function readEnv() {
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
function cfg(key, def = '') {
  if (process.env[key]) return process.env[key];
  const v = readEnv()[key];
  return v !== undefined && v !== '' ? v : def;
}

/** Set KEY in .env (creates it from .env.example). LF endings, no BOM. */
function setEnvKey(key, value) {
  if (!ENV_NAME_RE.test(key) || /[\r\n\0]/.test(String(value))) fail(`refusing to write ${key} to ${ENV_FILE}: invalid name or multi-line value`);
  withFileLock(ENV_FILE, () => {
    let text = fs.existsSync(ENV_FILE)
      ? fs.readFileSync(ENV_FILE, 'utf8')
      : (fs.existsSync(EXAMPLE_FILE) ? fs.readFileSync(EXAMPLE_FILE, 'utf8') : '');
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, line);
    else {
      if (text && !text.endsWith('\n')) text += '\n';
      text += `${line}\n`;
    }
    writeFileAtomic(ENV_FILE, text);
  });
}

/** Compose accepts forward slashes on Windows and avoids backslash escaping. */
const posixPath = (p) => String(p).replace(/\\/g, '/');

function hasCmd(cmd, args = ['--version']) {
  return !spawnSync(cmd, args, { stdio: 'ignore' }).error;
}

function tryChmod(p, mode) { try { fs.chmodSync(p, mode); } catch { /* not supported (Windows) */ } }

// ── host mode: workspace, tools, Orca and herdr on this machine ─────────────
// Nothing here needs Docker. `gojo setup` prepares the host.
const stateDir = () => {
  const d = cfg('GOJO_STATE_DIR', path.join(os.homedir(), '.local', 'share', 'gojo'));
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const DEFAULT_WORKSPACE_NAME = 'gojo';
const workspaceHome = () => posixPath(cfg('GOJO_WORKSPACE_HOME', path.join(os.homedir(), DEFAULT_WORKSPACE_NAME)));
const defaultWorkspaceDir = () => {
  const home = workspaceHome();
  const nested = path.join(home, DEFAULT_WORKSPACE_NAME);
  // Keep pre-registry installations at ~/gojo working until they are moved or
  // explicitly registered at another path. New installations use ~/gojo/gojo.
  if (fs.existsSync(path.join(home, 'domain.json')) && !fs.existsSync(path.join(nested, 'domain.json'))) return home;
  return nested;
};
let workspaceOverride = ''; // --workspace: per-invocation, never persisted
let guardedInvocation = false; // worktree guard runs per tool call: keep stderr quiet
let warnedEnvShadow = false;
let resolvedWorkspace = null;
const currentDirectory = () => { try { return process.cwd(); } catch { return ''; } };
// Precedence: --workspace, GOJO_WORKSPACE (process environment), the workspace
// containing the current directory, GOJO_WORKSPACE persisted in .env, the
// registry default, ~/gojo/gojo.
function resolveWorkspace() {
  if (workspaceOverride) return { dir: workspaceOverride, source: 'flag' };
  if (resolvedWorkspace) return resolvedWorkspace;
  return (resolvedWorkspace = computeWorkspace());
}
function computeWorkspace() {
  if (process.env.GOJO_WORKSPACE) return { dir: posixPath(process.env.GOJO_WORKSPACE), source: 'env', origin: 'process' };
  const settings = readGojoSettings();
  const entries = workspaceEntries(settings);
  const cwd = currentDirectory();
  const inside = cwd ? workspaceContaining(cwd, entries) : null;
  const persisted = readEnv().GOJO_WORKSPACE;
  // Older gojo versions wrote GOJO_WORKSPACE into the install .env. It is a
  // machine-wide pin: it applies outside any workspace, but a workspace you
  // stand in wins (only the process environment variable beats the cwd).
  if (persisted && inside && !guardedInvocation && !samePlace(persisted, inside.path) && !warnedEnvShadow) {
    warnedEnvShadow = true;
    warn(`GOJO_WORKSPACE in ${ENV_FILE} is ignored here (the current directory is in ${inside.name || path.basename(inside.path)}); it applies only outside any workspace`);
  }
  if (persisted && !inside) {
    if (!warnedEnvShadow && settings.workspace && !samePlace(persisted, settings.workspace)) {
      warnedEnvShadow = true;
      warn(`GOJO_WORKSPACE=${persisted} in ${ENV_FILE} shadows the registry's workspace ${settings.workspace}; remove that line to use the registry`);
    }
    return { dir: posixPath(persisted), source: 'env', origin: 'file' };
  }
  if (inside) return { dir: posixPath(inside.path), source: 'cwd', name: inside.name, registered: inside.registered };
  if (settings.workspace) return { dir: posixPath(settings.workspace), source: 'default' };
  return { dir: posixPath(defaultWorkspaceDir()), source: 'fallback' };
}
function workspaceDir() { return resolveWorkspace().dir; }
function sourceLabel(effective) {
  if (effective.source === 'fallback') return 'default';
  if (effective.source === 'env' && effective.origin === 'file') return 'GOJO_WORKSPACE in .env';
  return effective.source;
}
function samePlace(a, b) {
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}
function workspaceLabel(dir) {
  try {
    return findWorkspace(readGojoSettings(), dir)?.name || path.basename(path.resolve(dir));
  } catch { return path.basename(path.resolve(dir)); }
}
const NO_ANNOUNCE = new Set([undefined, 'new', 'init', 'clone', 'trust', 'workspaces', 'workspace', 'settings', 'skills', 'identity', 'env', 'run', 'orca', 'shell-init', 'hook']);
const READ_ONLY_SUBCOMMANDS = {
  worktree: ['list', 'path', 'context-path', 'whoami', 'guard'],
  repo: ['list'],
  repos: ['list'],
  wiki: ['show'],
  artifacts: ['show'],
  task: ['list', 'show', 'tree', 'status'],
  tasks: ['list', 'show', 'tree', 'status'],
  hooks: ['status'],
  mcp: ['status', 'logs', 'check', 'inspect', 'list'], // 'bundle' is handled below
  profile: ['list', 'validate', 'show'],
  plugins: ['status', 'list', 'show'],
};
const ALWAYS_READ_ONLY = new Set(['doctor', 'mcps', 'status']);
const DEFAULT_SUBCOMMAND = { worktree: 'list', repo: 'list', repos: 'list', wiki: 'show', artifacts: 'show', task: 'list', tasks: 'list', mcp: 'status', profile: 'list', plugins: 'status', hooks: 'status' };
function isMutatingCommand(cmd, opts) {
  if (cmd === 'trust') return !opts.show;
  if (!cmd || ALWAYS_READ_ONLY.has(cmd) || NO_ANNOUNCE.has(cmd)) return false;
  const readOnly = READ_ONLY_SUBCOMMANDS[cmd];
  if (!readOnly) return true; // sync, configure, setup, add-mcp, publish, branch, herdr, ...
  const sub = opts.positionals[0] || DEFAULT_SUBCOMMAND[cmd];
  if ((cmd === 'task' || cmd === 'tasks') && sub === 'repo') return !['show', undefined].includes(opts.positionals[1]);
  if (cmd === 'mcp' && sub === 'bundle') return !['list', undefined].includes(opts.positionals[1]);
  return !readOnly.includes(sub);
}
// A directory that merely contains a domain.json may be a repository checkout,
// not the user's workspace: reporting commands may use it, writes need registration.
function requireRegisteredWorkspace(cmd, opts) {
  if (!isMutatingCommand(cmd, opts)) return;
  const resolved = resolveWorkspace();
  if (resolved.source === 'cwd' && resolved.registered === false) {
    fail(`${resolved.dir} has a domain.json but is not registered; run gojo workspaces add ${path.basename(resolved.dir)} ${resolved.dir} or pass --workspace ${resolved.dir}`);
  }
}
// One line on stderr (stdout carries parseable output) whenever the effective
// workspace is not what the registry default or the current directory suggests.
function announceWorkspace(cmd, opts) {
  if (NO_ANNOUNCE.has(cmd) || opts.json || opts.shell) return;
  if (cmd === 'worktree' && ['whoami', 'path', 'context-path', 'guard'].includes(opts.positionals[0])) return;
  try {
    const effective = resolveWorkspace();
    const settings = readGojoSettings();
    const cwd = currentDirectory();
    const inside = cwd ? workspaceContaining(cwd, workspaceEntries(settings)) : null;
    const differsFromDefault = !(settings.workspace && samePlace(settings.workspace, effective.dir));
    const insideElsewhere = Boolean(inside) && !samePlace(inside.path, effective.dir);
    const why = {
      flag: '--workspace',
      env: effective.origin === 'file' ? `GOJO_WORKSPACE in ${ENV_FILE}` : 'GOJO_WORKSPACE',
      cwd: 'current directory',
    }[effective.source];
    if (!((why && differsFromDefault) || insideElsewhere)) return;
    const unregistered = (item) => (item.registered === false ? ', unregistered' : '');
    let label = why || 'default';
    if (effective.source === 'cwd') label += unregistered(effective);
    const elsewhere = insideElsewhere
      ? `; current directory is in ${inside.name || path.basename(inside.path)}${unregistered(inside)}`
      : '';
    process.stderr.write(`==> workspace: ${workspaceLabel(effective.dir)} (${label})${elsewhere}\n`);
  } catch { /* the command itself reports unreadable settings */ }
}
const orcaPidFile = () => path.join(stateDir(), 'orca-serve.pid');
const orcaLogFile = () => path.join(stateDir(), 'orca-serve.log');

const hasBrew = () => process.platform === 'darwin' && !spawnSync('brew', ['--version'], { stdio: 'ignore' }).error;
const orcaCli = () => (hasCmd('orca') ? 'orca' : null);
const orcaVersion = () => cfg('ORCA_VERSION', '1.4.284');

function installHerdr() {
  if (hasCmd('herdr')) { note('herdr: already installed'); return; }
  if (!hasBrew()) fail('herdr: install it manually (macOS: brew install herdr; other platforms: https://herdr.dev)');
  say('installing herdr (Homebrew)');
  if (spawnSync('brew', ['install', 'herdr'], { stdio: 'inherit' }).status !== 0) fail('brew install herdr failed');
}

function installOrca() {
  if (orcaCli()) { note('orca: already installed'); return; }
  if (!hasBrew()) {
    fail('orca: install it from https://github.com/stablyai/orca/releases/latest ' +
      '(macOS Apple Silicon: orca-macos-arm64.dmg), then re-run. `orca serve` ships with the app.');
  }
  // `orca serve` ships with the desktop app; building the monorepo from source
  // is the contributor path, not a supported way to get a server.
  say('installing Orca (Homebrew cask stablyai/orca/orca)');
  if (spawnSync('brew', ['install', '--cask', 'stablyai/orca/orca'], { stdio: 'inherit' }).status !== 0) {
    fail('brew install failed; alternative: https://github.com/stablyai/orca/releases/latest/download/orca-macos-arm64.dmg');
  }
}

function profileRows(ws = workspaceDir()) {
  const rows = [];
  for (const [kind, root] of [['workspace', workspaceProfilesRoot(ws)], ['bundled', path.join(HERE, 'profiles')], ['home', path.join(gojoConfigHome(), 'profiles')]]) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root).sort()) {
      const dir = path.join(root, name);
      if (fs.existsSync(path.join(dir, 'gojo.json'))) rows.push({ name, kind, dir });
    }
  }
  return rows;
}

/**
 * Locked read-modify-write of a workspace domain.json. `mutate` receives the
 * file as parsed under the lock and returns the next object, or null to leave
 * the file untouched; the effective domain is returned either way. Never write
 * a domain object that was read before the lock was taken.
 */
function updateDomain(ws, mutate, { backup = false } = {}) {
  const file = domainFile(ws);
  return withFileLock(file, () => {
    const domain = readJsonStrict(file, null);
    if (!domain) fail(`${file} is missing; create the workspace first`);
    const next = mutate(domain);
    if (!next) return domain;
    writeJson(file, next, backup);
    return next;
  });
}

function selectDomainProfile(ws, name) {
  if (!namedProfile(ws, name)) fail(`unknown profile '${name}' (not in ${workspaceProfilesRoot(ws)}, bundled or home)`);
  let same = false;
  updateDomain(ws, (domain) => {
    same = domain.profile === name;
    if (same) return null;
    domain.profile = name;
    return domain;
  });
  return !same;
}

function setDefaultProfile(name) {
  if (!namedProfile(workspaceDir(), name)) fail(`unknown bundled/home profile '${name}'`);
  updateGojoSettings((settings) => ({ ...settings, defaultProfile: name }));
}

/**
 * Locked read-modify-write of ~/.gojo/settings.json: `mutate` receives the
 * current (validated) settings and returns the next object, written atomically.
 */
function updateGojoSettings(mutate) {
  fs.mkdirSync(gojoConfigHome(), { recursive: true });
  return withFileLock(gojoSettingsFile(), () => {
    const next = mutate(readGojoSettings());
    writeJson(gojoSettingsFile(), next, false);
    resolvedWorkspace = null; // the registry changed; resolve again on next use
    return next;
  });
}

function warnWorkspaceOverride(dir) {
  const fromEnv = process.env.GOJO_WORKSPACE;
  const fromFile = readEnv().GOJO_WORKSPACE;
  if (fromEnv) {
    if (path.resolve(fromEnv) !== path.resolve(dir)) warn(`GOJO_WORKSPACE=${fromEnv} (environment) still takes precedence; unset it to use this workspace`);
  } else if (fromFile && path.resolve(fromFile) !== path.resolve(dir)) {
    warn(`GOJO_WORKSPACE in ${ENV_FILE} still applies outside any workspace and shadows the registry default; remove that line to use ${dir} there`);
  }
}

function rememberWorkspace(dir, { name, teamName, activate = true } = {}) {
  try {
    const domain = rawDomain(dir);
    return updateGojoSettings((current) => registerWorkspace(current, {
      name, directory: posixPath(dir), teamName: teamName || domain?.teamName,
    }, { activate }));
  } catch (e) { fail(e.message); }
}

function setDefaultWorkspace(dir, options = {}) {
  const settings = rememberWorkspace(dir, options);
  note(`workspace=${settings.workspace} (${gojoSettingsFile()})`);
  warnWorkspaceOverride(dir);
}

// gojo never uses a per-workspace Claude config home: Claude Code keeps its
// own state in ~/.claude (or CLAUDE_CONFIG_DIR), and workspace skills go to
// <workspace>/.claude/skills. A `.claude-home` shim is a leftover of the old
// container layout and is refused.
function claudeHomeShimProblems(ws) {
  const problems = [];
  const dir = cfg('CLAUDE_CONFIG_DIR', '');
  if (dir && path.basename(path.resolve(dir)) === '.claude-home') {
    problems.push(`CLAUDE_CONFIG_DIR=${dir} points at a .claude-home shim; unset it (Claude Code defaults to ~/.claude)`);
  }
  if (ws && fs.existsSync(path.join(ws, '.claude-home'))) {
    problems.push(`${path.join(ws, '.claude-home')} exists; remove it (gojo does not use .claude-home)`);
  }
  return problems;
}
function assertNoClaudeHomeShim(ws) {
  const problems = claudeHomeShimProblems(ws);
  if (problems.length) fail(problems.join('\n  '));
}

const bundledSkillsDir = () => path.join(HERE, 'skills');
const bundledSkillNames = () => (fs.existsSync(bundledSkillsDir())
  ? fs.readdirSync(bundledSkillsDir()).filter((n) => fs.existsSync(path.join(bundledSkillsDir(), n, 'SKILL.md')))
  : []);

// Skills come in two kinds. `gojo-setup` runs from the home directory and lives
// in the Claude config home. Every other bundled skill drives work *inside* a
// gojo workspace: it installs into one workspace's `.claude/skills`, into the
// gojo directory (`~/gojo`, GOJO_WORKSPACE_HOME) for sessions started there,
// or into the Claude config home (`--scope user`) for sessions that start
// inside a main clone or task worktree, where Claude Code cannot see workspace
// skills. Each gates itself on `gojo status --json`, so it stays inert outside
// a gojo workspace either way.
const USER_SKILLS = new Set(['gojo-setup']);
const skillKind = (name) => (USER_SKILLS.has(name) ? 'user' : 'workspace');
const SKILL_SCOPES = ['user', 'workspace', 'directory'];

function skillTarget(scope) {
  if (scope === 'user') return { root: claudeSkillsDir(), where: `Claude home (${claudeSkillsDir()})` };
  if (scope === 'directory') {
    const dir = workspaceHome();
    return { root: path.join(dir, '.claude', 'skills'), base: dir, where: `gojo directory (${dir})` };
  }
  const ws = workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run from inside a workspace or pass --workspace`);
  return { root: path.join(ws, '.claude', 'skills'), base: ws, ws, where: `workspace (${ws})` };
}

function cmdSkills(opts) {
  const sub = opts.positionals[0] || 'list';
  const names = bundledSkillNames();
  if (sub === 'list') {
    say(`skills bundled with gojo ${VERSION} (${names.length})`);
    const home = claudeSkillsDir();
    let ws = null;
    try { const dir = workspaceDir(); if (fs.existsSync(domainFile(dir))) ws = dir; } catch { /* no workspace is fine */ }
    const gojoDir = path.join(workspaceHome(), '.claude', 'skills');
    for (const n of names) {
      const here = [];
      if (ws && fs.existsSync(path.join(ws, '.claude', 'skills', n, 'SKILL.md'))) here.push('workspace (.claude/skills)');
      if (ws && fs.existsSync(path.join(ws, '.gojo', 'skills', n, 'SKILL.md'))) here.push('workspace source (.gojo/skills)');
      if (fs.existsSync(path.join(gojoDir, n, 'SKILL.md'))) here.push(`gojo directory (${gojoDir})`);
      const inHome = fs.existsSync(path.join(home, n, 'SKILL.md'));
      if (inHome) here.push(`Claude home (${home})`);
      const kind = skillKind(n);
      const hint = kind === 'user' ? (inHome ? '' : `; not in ${home} (gojo skills install)`) : (here.length ? '' : '; gojo skills install [--scope user|workspace|directory]');
      note(`${n.padEnd(24)} ${kind.padEnd(9)} installed: ${here.join(', ') || 'nowhere'}${hint}`);
    }
    return;
  }
  if (sub === 'install') {
    assertNoClaudeHomeShim(null);
    const scope = opts.scope || '';
    if (scope && !SKILL_SCOPES.includes(scope)) fail(`unknown skills scope '${scope}' (${SKILL_SCOPES.join('|')})`);
    const wanted = opts.positionals.slice(1);
    for (const n of wanted) if (!names.includes(n)) fail(`unknown bundled skill '${n}' (gojo skills list)`);
    // No name and no scope keeps the old meaning: the home-directory skills.
    // A scope with no name installs every skill valid for that scope; the
    // workspace skills may also go into the Claude config home because Claude
    // Code does not load workspace skills in sessions started inside a main
    // clone or a task worktree. They gate themselves on `gojo status --json`,
    // so they stay inert outside a gojo workspace.
    const chosen = wanted.length ? wanted : (scope
      ? names.filter((n) => scope === 'user' || skillKind(n) === 'workspace')
      : names.filter((n) => skillKind(n) === 'user'));
    if (!chosen.length) fail(`no bundled skills to install for scope ${scope || 'user'}`);
    for (const n of chosen) {
      const target = scope || skillKind(n);
      if (target !== 'user' && skillKind(n) === 'user') fail(`${n} runs from the home directory; install it without --scope (Claude config home)`);
    }
    for (const n of chosen) {
      const target = skillTarget(scope || skillKind(n));
      if (!simpleName(n)) fail(`skill name ${JSON.stringify(n)} must be a simple name`);
      const base = target.base || target.root;
      const dest = assertNoSymlinkBelow(base, path.join(target.root, n), `skill ${n}`);
      if (target.base) fs.mkdirSync(target.root, { recursive: true });
      // A differing install (local edits, another version) is backed up first.
      const changed = replaceTree(base, path.join(bundledSkillsDir(), n), dest, `skill-${n}`);
      note(changed ? `installed skill ${n} -> ${dest}` : `skill ${n} already up to date in ${dest}`);
      // `gojo sync` re-materializes .gojo/skills over .claude/skills: keep that copy current too.
      const source = target.ws && path.join(target.ws, '.gojo', 'skills', n);
      if (source && fs.existsSync(source) && replaceTree(target.ws, path.join(bundledSkillsDir(), n), source, `skill-source-${n}`)) {
        note(`refreshed ${path.relative(target.ws, source)} (commit it to share the update)`);
      }
    }
    return;
  }
  return fail('usage: gojo skills [list] | gojo skills install [--scope user|workspace|directory] [name...]');
}

function cmdIdentity(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws) || {};
  const identity = workspaceIdentity(domain, { username: usernameOverride(opts) });
  say(`user:     ${identity.username}`);
  note(`os:       ${identity.os}`);
  note(`source:   ${usernameSource(opts)}`);
  note(`team:     ${identity.teamName || '(not configured; use gojo branch --team <teamName>)'}`);
  note(`common:   ${identity.commonBranch || '(not configured)'}`);
  note(`user:     ${identity.userBranch || '(not configured)'}`);
}

function cmdBranch(opts) {
  const ws = opts.workspacePath || workspaceDir();
  let domain = rawDomain(ws) || fail(`${domainFile(ws)} is missing; create the workspace first`);
  if (opts.team) {
    const team = opts.team.trim();
    if (domain.teamName && domain.teamName !== team) fail(`teamName is already '${domain.teamName}' in ${domainFile(ws)}`);
    if (!domain.teamName) {
      // Reuse the identity validator before changing the shared domain file.
      workspaceIdentity({ ...domain, teamName: team });
      domain = updateDomain(ws, (current) => {
        if (current.teamName && current.teamName !== team) fail(`teamName is already '${current.teamName}' in ${domainFile(ws)}`);
        if (current.teamName) return null;
        current.teamName = team;
        return current;
      });
      note(`teamName=${team} recorded in ${domainFile(ws)}`);
    }
  }
  const state = selectWorkspaceBranch(ws, domain, { common: Boolean(opts.common), username: usernameOverride(opts) });
  if (opts.user) note(`username=${rememberUsername(opts.user)} recorded in ${gojoSettingsFile()}`);
  say(`${state.changed ? 'switched to' : 'already on'} ${state.target}`);
  note(`user:     ${state.username}`);
  note(`os:       ${state.os}`);
  note(`common:   ${state.commonBranch}${state.commonExists ? '' : state.commits ? ' (created at HEAD)' : ' (unborn until the first commit)'}`);
  note(`user:     ${state.userBranch}${state.userExists ? '' : state.commits ? '' : ' (unborn until the first commit)'}`);
  if (!state.commits) note('no commit was created; the first commit will materialize the current branch');
}

async function cmdNew(opts) {
  const resuming = Boolean(opts.resume);
  if (resuming && opts.workspacePath) fail('--workspace cannot be combined with --resume; use --path to select the incomplete workspace');

  let name = opts.positionals[0] || DEFAULT_WORKSPACE_NAME;
  let ws = posixPath(opts.path ? path.resolve(opts.path) : path.join(workspaceHome(), name));
  let marker = null;
  let creation;
  let existingDomain = null;

  if (resuming) {
    // A resume never prompts: every creation choice comes from the marker.
    marker = readIncompleteSetup(ws);
    if (opts.positionals[0] && opts.positionals[0] !== marker.name) {
      fail(`workspace name '${opts.positionals[0]}' does not match the incomplete setup '${marker.name}'; nothing was changed`);
    }
    name = marker.name;
    creation = resolveResumeCreationOptions(marker, opts);
    for (const key of ['wiki', 'artifacts']) if (creation[key]) assertGitSource(creation[key], key);
    if (creation.team) workspaceIdentity({ teamName: creation.team }, { username: creation.user });
    existingDomain = rawDomain(ws);
    assertDomainMatchesIncompleteSetup(existingDomain, marker, domainFile(ws));
  } else {
    // Team comes first in interactive setup: it names the shared workspace branch.
    if (!opts.team && !opts.yes && process.stdin.isTTY) {
      opts.team = await askText('Team name (shared branch)', DEFAULT_WORKSPACE_NAME);
    }
    if (opts.user) opts.user = normalizeUsername(opts.user);
    if (!opts.user && !opts.yes && process.stdin.isTTY) {
      opts.user = await askText(`Username (user branch <user>/${platformName()})`, settingsUsername() || currentUsername());
    }
    if (opts.wiki === undefined && !opts.yes && process.stdin.isTTY) {
      opts.wiki = await askText('Wiki repository URL (blank = wiki/ inside this workspace)', '');
    }
    if (opts.artifacts === undefined && !opts.yes && process.stdin.isTTY) {
      opts.artifacts = await askText('Artifacts repository URL (blank = local only, not tracked)', '');
    }
    for (const [label, url] of [['wiki', opts.wiki], ['artifacts', opts.artifacts]]) if (url) assertGitSource(url, label);
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.')) fail('workspace name must be one simple path segment, e.g. gojo');
    if (fs.existsSync(ws) && fs.readdirSync(ws).filter((n) => n !== '.DS_Store').length) {
      const incomplete = tryReadIncompleteSetup(ws);
      if (incomplete) fail(`valid incomplete-setup marker found; run ${resumeCommand(incomplete.name, ws)}`);
      fail(`${ws} already exists and is not empty; choose another name or remove it first`);
    }
  }

  const source = creation?.envFrom || (opts.envFrom ? physicalChildPath(opts.envFrom) : null);
  const profile = creation?.profile || opts.profile || (source ? path.basename(source) : '') ||
    cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
  if (!/^[A-Za-z0-9._-]+$/.test(profile) || profile === '.' || profile === '..') fail('environment name must be one simple path segment');
  const workspaceEnvironment = path.join(ws, '.gojo', 'profiles', profile, 'gojo.json');
  const sourceAvailable = Boolean(source && fs.existsSync(path.join(source, 'gojo.json')));
  if (source && !sourceAvailable && (!resuming || !fs.existsSync(workspaceEnvironment))) {
    fail(`${source} is not an environment (no gojo.json); nothing was changed`);
  }

  if (!creation) {
    const effectiveUser = opts.user
      ? normalizeUsername(opts.user)
      : opts.team ? normalizeUsername(settingsUsername() || currentUsername()) : null;
    if (opts.team) workspaceIdentity({ teamName: opts.team }, { username: effectiveUser });
    creation = {
      team: opts.team || null,
      user: effectiveUser,
      profile,
      envFrom: source,
      wiki: opts.wiki || null,
      artifacts: opts.artifacts || null,
      makeDefault: Boolean(opts.makeDefault),
      noPlugins: Boolean(opts.noPlugins),
      noMcp: Boolean(opts.noMcp),
      noAgents: Boolean(opts.noAgents),
    };
  }
  assertNoClaudeHomeShim(ws);

  // Validate every copy destination before the first write. In particular, a
  // symlinked .gojo/profiles must not turn resume into a partial scaffold.
  const environmentFilter = (f) => !/(^|\/)(\.DS_Store|out|__pycache__|logs)$/.test(f) && !/\/mcp\/\.env(\..*)?$/.test(f);
  const copies = [];
  if (sourceAvailable) copies.push({ source, destination: path.join(ws, '.gojo', 'profiles', profile), filter: environmentFilter });
  for (const skill of bundledSkillNames()) {
    copies.push({ source: path.join(bundledSkillsDir(), skill), destination: path.join(ws, '.gojo', 'skills', skill), filter: () => true });
  }
  for (const item of copies) assertCopyTreeMissing(item.source, item.destination, { filter: item.filter, destinationRoot: ws });

  const recovery = resumeCommand(name, ws);
  if (resuming) {
    say(`resuming workspace ${name} at ${ws}`);
    armPendingRecovery(recovery);
  } else {
    say(`creating workspace ${name} at ${ws}`);
    fs.mkdirSync(ws, { recursive: true });
    writeIncompleteSetup(ws, {
      schemaVersion: 1,
      marker: 'gojo-new-incomplete',
      name,
      createdAt: new Date().toISOString(),
      engineVersion: VERSION,
      options: creation,
    });
    armPendingRecovery(recovery);
  }
  // Everything below targets the new workspace whether or not it becomes default.
  workspaceOverride = ws;
  opts.workspacePath = ws;

  for (const item of copies) copyTreeMissing(item.source, item.destination, { filter: item.filter, destinationRoot: ws });
  if (sourceAvailable) note(`copied environment ${profile} from ${source} (credentials stay in ${secretsFile()})`);
  else if (source) note(`source environment ${source} is unavailable; using the existing workspace copy`);

  if (!existingDomain) {
    const scaffold = readJson(path.join(HERE, 'domain.example.json'), null);
    if (!scaffold) fail('packaged domain.example.json is invalid');
    scaffold.profile = profile;
    if (creation.team) scaffold.teamName = creation.team;
    if (creation.wiki) scaffold.wiki = { ...(scaffold.wiki || {}), path: scaffold.wiki?.path || 'wiki', repo: creation.wiki };
    if (creation.artifacts) scaffold.artifacts = { ...(scaffold.artifacts || {}), path: scaffold.artifacts?.path || 'artifacts', repo: creation.artifacts };
    writeJson(domainFile(ws), scaffold, false);
    note(`created ${domainFile(ws)} with profile ${profile}`);
  }
  const schemaDest = path.join(ws, 'domain.schema.json');
  if (!fs.existsSync(schemaDest)) fs.copyFileSync(path.join(HERE, 'domain.schema.json'), schemaDest);

  // Git and branch selection precede every fallible reconciliation step. Resume
  // deliberately uses the persisted domain, preserving edits to other fields.
  const branchDomain = rawDomain(ws);
  const branchState = ensureWorkspaceGit(ws, branchDomain, { username: creation.user, selectBranch: true });
  if (branchDomain?.teamName) note(`branches: common ${branchState.commonBranch}, user ${branchState.userBranch}; now on ${branchState.target}`);
  else note('team not set; run gojo branch --team <teamName> when ready');
  if (!namedProfile(ws, profile)) fail(`environment '${profile}' is not available (use --env-from DIR or gojo profile list)`);

  const before = readGojoSettings();
  const activate = creation.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) setDefaultWorkspace(ws, { name, teamName: branchDomain?.teamName });
  else {
    rememberWorkspace(ws, { name, teamName: branchDomain?.teamName, activate: false });
    const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
    note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${name} (or pass --default)`);
  }
  if (creation.user) rememberUsername(creation.user);
  await promptFirstMcpSelection(ws, { interactive: !resuming && !opts.yes });
  await syncDomain({ ...opts, ...creation, workspacePath: ws, deferSubmoduleRegistration: true, recordCreationTrust: !resuming });
  syncBundleSourcesForSetup(ws, { ...opts, ...creation });

  // A soft bundle/plugin warning is still a completed setup. Only a fully
  // successful marker removal disarms the process-exit recovery hint.
  removeIncompleteSetup(ws, name);
  clearPendingRecovery();
  say(`workspace ${name} ready: ${ws}`);
  note('next: gojo configure, then gojo doctor');
}

async function askText(question, fallback = '') {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ''} `)).trim();
  rl.close();
  return answer || fallback;
}

async function askYes(question, fallback = true) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  rl.close();
  if (!answer) return fallback;
  return answer === 'y' || answer === 'yes';
}

async function askChoice(question, options, fallback) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  options.forEach((option, i) => process.stdout.write(`  ${i + 1}) ${option}${option === fallback ? ' (current)' : ''}\n`));
  const answer = (await rl.question(`${question} [${fallback}] `)).trim();
  rl.close();
  if (!answer) return fallback;
  const picked = options[Number(answer) - 1] || (options.includes(answer) ? answer : null);
  return picked || fail(`'${answer}' is not one of: ${options.join(', ')}`);
}

const profileFeature = (ws, key) =>
  Boolean(readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).features?.[key]);

/**
 * Tool checks an environment declares in its gojo.json, e.g.
 *   "checks": [{"name": "vpn", "command": ["vpnctl", "status"],
 *               "missing": "install vpnctl", "failing": "run vpnctl up"}]
 * gojo only runs the command and reports; it never installs or logs in.
 */
function runEnvironmentChecks(ws) {
  const checks = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).checks || [];
  if (!checks.length) return;
  assertWorkspaceStillTrusted(ws);
  for (const c of checks) {
    const st = spawnSync(c.command[0], c.command.slice(1), { encoding: 'utf8', timeout: 20000 });
    if (st.error?.code === 'ENOENT') {
      warn(`${c.name}: ${c.command[0]} not found${c.missing ? ` - ${c.missing}` : ''}`);
      continue;
    }
    note(`${c.name}: ${st.status === 0 ? ((st.stdout || '').trim().split('\n')[0] || 'ok') : (c.failing || `'${c.command.join(' ')}' failed`)}`);
  }
}

// ── SSH access ──────────────────────────────────────────────────────────────
// Every SSH remote the workspace and its profile will touch needs a working
// key. GitHub and Azure DevOps each register keys separately, so a profile that
// uses both needs both checked.
const sshProbes = new Map();

/** Remote URLs declared by domain.json (and, once resolvable, the profile). */
function declaredRemoteUrls(ws, { profile = false, bundles = true } = {}) {
  const domain = rawDomain(ws) || {};
  const urls = [];
  for (const item of domain.repositories?.items || []) if (item && typeof item === 'object') urls.push(item.repo);
  for (const key of ['wiki', ...SHARED_FOLDERS]) urls.push(domain[key]?.repo);
  if (bundles) for (const src of domain.mcp?.bundleSources || []) urls.push(src?.repository);
  const declaration = profileDeclaration(ws);
  if (declaration && !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source)) urls.push(declaration.source);
  if (profile) {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    if (bundles) for (const src of manifest.bundleSources || []) urls.push(src?.repository);
  }
  return urls.filter((u) => typeof u === 'string' && u);
}

function probeSshRemote(remote) {
  const key = `${remote.user}@${remote.host}:${remote.port}`;
  if (!sshProbes.has(key)) sshProbes.set(key, probeSshHost(remote));
  return sshProbes.get(key);
}

/**
 * Probe every SSH host the workspace needs. Returns rows
 * { label, status, text }; status 'ok' means authenticated, 'network' means
 * unreachable (advisory), anything else is a missing/rejected key.
 */
function sshAccessRows(ws, extraUrls = [], { bundles = true } = {}) {
  const rows = [];
  const seen = new Set();
  const check = (urls) => {
    for (const remote of sshHostsOf(urls)) {
      const label = remote.provider ? `${remote.provider.label} (${remote.host})` : remote.host;
      if (seen.has(label)) continue;
      seen.add(label);
      const result = probeSshRemote(remote);
      rows.push({
        label, status: result.status,
        text: result.status === 'ok' ? `SSH access to ${label}`
          : result.status === 'network' ? `${label}: could not reach host to verify SSH access (${result.detail || 'network error'})`
            : sshProblemText(remote, result),
      });
    }
  };
  check([...extraUrls, ...(rawDomain(ws) ? declaredRemoteUrls(ws, { bundles }) : [])]);
  // The profile's own sources can only be read once it resolves, which for a
  // Git profile needs the access just checked.
  if (rawDomain(ws) && rows.every((r) => r.status === 'ok' || r.status === 'network')) {
    try { check(declaredRemoteUrls(ws, { profile: true, bundles })); } catch { /* an unresolvable profile is reported elsewhere */ }
  }
  return rows;
}

/** Stop before cloning when a needed SSH key is missing; offline hosts only warn. */
function ensureSshAccess(ws, extraUrls = [], options = {}) {
  const rows = sshAccessRows(ws, extraUrls, options);
  for (const row of rows.filter((r) => r.status === 'network')) warn(row.text);
  const bad = rows.filter((r) => !['ok', 'network'].includes(r.status));
  if (bad.length) fail(`SSH access is not set up:\n  ${bad.map((r) => r.text).join('\n  ')}`);
}

/** Select (when asked) and verify the one profile this domain or machine uses. */
async function configureProfile(ws, opts) {
  say('profile');
  const hasDomain = Boolean(rawDomain(ws));
  let requested = opts.profile || '';
  if (requested && !namedProfile(ws, requested)) {
    fail(`unknown bundled/home profile '${requested}'; see gojo profile list`);
  }
  if (hasDomain) {
    if (requested && selectDomainProfile(ws, requested)) {
      note(`domain profile set to ${requested}; run gojo sync --update-lock to refresh domain.lock.json`);
    }
  } else {
    const names = profileRows().map((row) => row.name).filter((name, i, all) => all.indexOf(name) === i);
    if (!requested && !opts.yes) requested = await askChoice('Default profile for new domains', names, activeProfileName(ws));
    if (requested && requested !== readGojoSettings().defaultProfile) {
      setDefaultProfile(requested);
      note(`defaultProfile=${requested} (${gojoSettingsFile()}); used when scaffolding new domains`);
    }
  }
  const resolved = resolveProfile(ws);
  const manifest = readJson(path.join(resolved.dir, 'gojo.json'), {});
  const at = resolved.info.commit ? ` @ ${resolved.info.commit.slice(0, 12)}` : '';
  note(`${hasDomain ? 'domain profile' : 'default profile'}: ${manifest.name}${manifest.version ? ` ${manifest.version}` : ''} (${resolved.info.kind}${at})`);
  note(`location: ${resolved.dir}`);
  const features = Object.entries(manifest.features || {}).filter(([, v]) => v).map(([k]) => k);
  note(`features: ${features.length ? features.join(', ') : '(none)'}`);
  return resolved;
}

async function cmdSetup(opts) {
  if (inMsys) fail('Git Bash/MSYS is not supported; use WSL2 or PowerShell/cmd.');
  const ws = workspaceDir();
  assertNoClaudeHomeShim(ws);
  const url = opts.gitSsh || cfg('AGENT_WORKSPACE_GIT_SSH');
  say(`workspace: ${ws}`);
  const existingDomain = rawDomain(ws);
  if (existingDomain) ensureWorkspaceGit(ws, existingDomain, { username: usernameOverride(opts) });
  ensureSshAccess(ws, url ? [url] : [], { bundles: false });

  if (fs.existsSync(path.join(ws, '.git')) && rawDomain(ws)?.repositories?.submodules === false) {
    note('inventory-only workspace; skipping submodule checkout');
  } else if (fs.existsSync(path.join(ws, '.git'))) {
    note('already a git clone; initialising submodules');
    const r = spawnSync('git', ['-C', ws, 'submodule', 'update', '--init'], { stdio: 'inherit' });
    if (r.status !== 0) warn('submodule update failed; re-run later with git submodule update --init');
  } else if (!url) {
    warn('AGENT_WORKSPACE_GIT_SSH is not set, so no repository was cloned.');
    note('set it in .env or pass --git-ssh git@<host>:<owner>/<repo>.git');
  } else {
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      fail(`${ws} exists and is not empty but is not a git clone. Move it aside or set GOJO_WORKSPACE elsewhere.`);
    }
    say(`cloning agent workspace: ${url}`);
    assertGitSource(url, 'agent workspace');
    const r = spawnSync('git', ['clone', '--', url, ws], {
      stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (r.status !== 0) fail('git clone failed (check SSH access and that the URL is the SSH form)');
    ensureSshAccess(ws, [], { bundles: false }); // the clone brought the domain: its repositories may use other hosts
    // Same rule as gojo init: an inventory-only superproject must not check
    // out its gitlinks; submodule-mode domains initialize after the clone.
    if (rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
  }

  if (fs.existsSync(ws)) {
    if (fs.existsSync(path.join(ws, '.gojo'))) note('.gojo/ present');
    else if (fs.existsSync(path.join(ws, '.agent-workspace'))) note('legacy .agent-workspace/ present (rename it to .gojo when ready)');
    else warn('this workspace has no .gojo/ directory');

    // Local-only state stays out of git without editing the repo's .gitignore.
    for (const d of ['.gojo', '.claude']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    const exclude = path.join(ws, '.git', 'info', 'exclude');
    if (fs.existsSync(path.dirname(exclude))) {
      const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes('.claude/')) fs.appendFileSync(exclude, '\n.claude/\n');
    }
    if (!rawDomain(ws)) note('no domain.json yet; run gojo init in the workspace directory to create it');
    const name = spawnSync('git', ['-C', ws, 'config', 'user.name'], { encoding: 'utf8' }).stdout?.trim();
    if (!name) note("git identity not set in this workspace; set user.name/user.email before committing");
  }

  // The workspace is machine state (~/.gojo/settings.json registry) or a
  // per-invocation override; it is never persisted into the install .env.
  if (url) setEnvKey('AGENT_WORKSPACE_GIT_SSH', url);

  await configureProfile(ws, opts);
  const preparedPlugins = !opts.noPlugins && pluginConfig(ws).plugins?.length ? preparePlugins({ ws }) : null;
  await gateWorkspaceTrust(ws, opts);
  if (!opts.noMcp && !(await syncClients(ws, { nestedTrust: true }))) process.exitCode = 1;
  syncBundleSourcesForSetup(ws, opts);

  runEnvironmentChecks(ws);

  // The compatibility flags are explicit opt-ins; normal setup never probes or installs these tools.
  if (opts.orca) installOrca();
  if (opts.herdr) installHerdr();

  if (rawDomain(ws)) ensureDomainIgnores(ws);
  if (preparedPlugins) {
    const previousSoftErrors = softErrors;
    softErrors = true;
    try { syncPlugins({ ws, prepared: preparedPlugins }); } catch (e) { warn(`mandatory plugins not synced: ${e.message}`); } finally { softErrors = previousSoftErrors; }
  }

  await offerUserScopeHooks(ws, opts);

  process.stdout.write(`
Done. Workspace: ${ws}
  Optional tools (not required): Orca (gojo orca install), herdr (gojo herdr)
`);
}

/**
 * Sessions started inside a main clone or task worktree read only the user
 * Claude settings. Interactive configure offers user-scope hooks; -y and non-TTY
 * runs only print the command (user settings are never written silently).
 */
async function offerUserScopeHooks(ws, opts) {
  let clones = 0;
  // An advisory hint must never abort configure: fail() exits unless run softly.
  try { if (rawDomain(ws)) clones = softly(() => mainCloneDirs(ws, loadDomain(ws)).length); } catch { return; }
  if (!clones || hooksState('user', ws)) return;
  const hint = 'user-scope gojo hooks guard Claude sessions started inside a main clone or task worktree: gojo hooks install --scope user';
  if (opts.yes || !process.stdin.isTTY) { note(hint); return; }
  if (!(await askYes('install user-scope gojo hooks (Claude settings in your home directory)?', true))) { note(hint); return; }
  try {
    manageHooks('user', ws);
    note(`installed gojo hooks in ${hooksFile('user', ws)}`);
  } catch (e) { warn(`user-scope gojo hooks were not installed: ${e.message}`); }
}

function cmdOrcaStart() {
  const cli = orcaCli();
  if (!cli) fail('orca CLI not found — run `gojo orca install` first');
  const existing = readPid(orcaPidFile());
  if (existing) fail(`orca serve already running (pid ${existing}); use \`gojo orca stop\` first`);
  const port = cfg('GOJO_ORCA_PORT', '6768');
  const log = orcaLogFile();
  const out = fs.openSync(log, 'a');
  const child = spawn(cli, ['serve', '--port', String(port), '--pairing-address', '127.0.0.1'], {
    cwd: fs.existsSync(workspaceDir()) ? workspaceDir() : os.homedir(),
    detached: true, stdio: ['ignore', out, out], env: process.env,
  });
  child.unref();
  fs.writeFileSync(orcaPidFile(), String(child.pid));
  fs.closeSync(out);
  say(`orca serve started (pid ${child.pid})`);
  note(`port:   ${port} (loopback)`);
  note(`log:    ${log}`);
  note(`pairing: watch the log for the access link — it is a secret`);
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    if (!pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch { return null; }
}

function cmdOrcaStop() {
  const pid = readPid(orcaPidFile());
  if (!pid) { note('orca serve is not running (no live pidfile)'); fs.rmSync(orcaPidFile(), { force: true }); return; }
  process.kill(pid, 'SIGTERM');
  fs.rmSync(orcaPidFile(), { force: true });
  say(`sent SIGTERM to orca serve (pid ${pid})`);
}

function cmdOrcaStatus() {
  const pid = readPid(orcaPidFile());
  const port = cfg('GOJO_ORCA_PORT', '6768');
  say(`orca cli: ${orcaCli() || `not installed (pinned release ${orcaVersion()})`}`);
  say(`serve:    ${pid ? `running (pid ${pid})` : 'not running'}`);
  note(`port ${port}, log ${orcaLogFile()}`);
}

// ── MCP management ──────────────────────────────────────────────────────────
// Layout in the workspace:
//   .gojo/       shared through git: workspace assets, mcp/ gateway sources
//   .claude/     local only (skills, plugins, state) - kept out of git
//   domain.json  shared workspace desired state
//   ~/.gojo.json LOCAL credential store, outside the workspace, mode 0600
const secretsFile = () => cfg('GOJO_SECRETS_FILE', path.join(os.homedir(), '.gojo.json'));
const gatewayBase = () => cfg('GOJO_MCP_GATEWAY', `http://127.0.0.1:${cfg('GOJO_MCP_PORT', '3100')}`);

/**
 * Read a JSON file. A missing file yields `fallback`; a file that exists but
 * does not parse is reported (warning) and also yields `fallback`. Callers that
 * will write the file back must use readJsonStrict instead, so a corrupt file is
 * never silently replaced by a default.
 */
function readJson(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return fallback;
    warn(`cannot read ${file}: ${e.message}`);
    return fallback;
  }
  try { return JSON.parse(text); }
  catch (e) { warn(`${file} is invalid JSON (ignored): ${e.message}`); return fallback; }
}

/** Like readJson, but a parse or read error (anything except ENOENT) is fatal. */
function readJsonStrict(file, fallback, { object = true } = {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return fallback;
    return fail(`cannot read ${file}: ${e.message}`);
  }
  let doc;
  try { doc = JSON.parse(text); }
  catch (e) { return fail(`${file} is invalid JSON; fix or move it aside (nothing was changed): ${e.message}`); }
  if (object && (!doc || typeof doc !== 'object' || Array.isArray(doc))) fail(`${file} must contain a JSON object`);
  return doc;
}

/**
 * Atomic replace: write a sibling temp file (created exclusively), fsync it,
 * then rename over the target. `mode` defaults to the target's current mode.
 */
function writeFileAtomic(file, data, { mode } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let want = mode;
  if (want === undefined) {
    try { want = fs.statSync(file).mode & 0o777; } catch { want = 0o666; }
  }
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', want);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  if (mode !== undefined) tryChmod(tmp, mode); // umask must not widen nor narrow an explicit mode
  try { fs.renameSync(tmp, file); }
  catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch { /* not supported (Windows) */ }
}

function writeJson(file, obj, backup = true, options = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`, options);
}

/**
 * Cross-process mutual exclusion for read-modify-write of one file: an atomic
 * mkdir of `<file>.lock` holding the owner's pid and host. A lock whose owner
 * is a dead process on this host is reclaimed; any other lock is waited for.
 */
function withFileLock(file, fn, { timeoutMs = Number(cfg('GOJO_LOCK_TIMEOUT_MS', '15000')) } = {}) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner = path.join(lock, 'owner');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, host: os.hostname() }));
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let info = null;
      try { info = JSON.parse(fs.readFileSync(owner, 'utf8')); } catch { /* being written */ }
      if (info?.host === os.hostname() && Number.isInteger(info.pid) && !pidAlive(info.pid)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) fail(`${file} is locked by ${info ? `pid ${info.pid} on ${info.host}` : 'another gojo process'}; retry, or remove ${lock} if no gojo is running`);
      sleep(50);
    }
  }
  heldLocks.add(lock); // fail() exits without running finally blocks
  try { return fn(); }
  finally { fs.rmSync(lock, { recursive: true, force: true }); heldLocks.delete(lock); }
}
const heldLocks = new Set();
process.on('exit', () => { for (const lock of heldLocks) { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* best effort */ } } });

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The local credential store (~/.gojo.json): a flat object of string values. */
function readSecrets() {
  const doc = readJsonStrict(secretsFile(), {});
  for (const [k, v] of Object.entries(doc)) {
    if (typeof v !== 'string') fail(`${secretsFile()}: value of ${k} must be a string`);
  }
  return doc;
}

/** Locked read-modify-write of the credential store; written atomically at 0600. */
function updateSecrets(mutate) {
  const file = secretsFile();
  return withFileLock(file, () => {
    const store = readSecrets();
    const result = mutate(store);
    writeJson(file, store, false, { mode: 0o600 });
    return result;
  });
}
// ── domain and profiles ─────────────────────────────────────────────────────
// domain.json is desired state for ONE workspace. A profile supplies reusable
// organization behavior/defaults; gojo performs the reconciliation. Local
// runtime state remains outside the shared domain.
const DOMAIN_FILE = 'domain.json';
const DOMAIN_LOCAL_FILE = 'domain.local.json';
const DOMAIN_LOCK_FILE = 'domain.lock.json';
const DOMAIN_LOCK_SCHEMA_FILE = 'domain.lock.schema.json';
// Layout version of domain.lock.json. 1: engine.cliSha256 (pre-0.7);
// 2: lockFormat + engine.version, engine content no longer pinned.
const LOCK_FORMAT = 2;
const DOMAIN_IGNORES = ['/.claude/', '/.worktrees/', '/domain.local.json', '/.gojo/context/active/'];

const domainFile = (ws) => path.join(ws, DOMAIN_FILE);
const gojoConfigHome = () => cfg('GOJO_CONFIG_HOME', path.join(os.homedir(), '.gojo'));
const gojoSettingsFile = () => path.join(gojoConfigHome(), 'settings.json');

function readGojoSettings() {
  const file = gojoSettingsFile();
  if (!fs.existsSync(file)) return {};
  let settings;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail(`${file} must contain a JSON object`);
  for (const key of Object.keys(settings)) if (!['defaultProfile', 'workspace', 'workspaces', 'username', 'trustMigrated', 'trustMigrationPending'].includes(key)) fail(`${file}: unsupported setting '${key}'`);
  for (const problem of migrationSettingsProblems(settings)) fail(`${file}: ${problem}`);
  try { validateWorkspaceRegistry(settings.workspaces); }
  catch (e) { fail(`${file}: ${e.message}`); }
  if (settings.workspace !== undefined && (typeof settings.workspace !== 'string' || !path.isAbsolute(settings.workspace))) {
    fail(`${file}: workspace must be an absolute path`);
  }
  if (settings.defaultProfile !== undefined && !/^[A-Za-z0-9._-]+$/.test(settings.defaultProfile)) {
    fail(`${file}: defaultProfile must be a simple profile name`);
  }
  if (settings.username !== undefined) {
    if (typeof settings.username !== 'string') fail(`${file}: username must be a string`);
    try { normalizeUsername(settings.username); } catch (e) { fail(`${file}: ${e.message}`); }
  }
  return settings;
}

// Identity is machine-local. The username names the `<user>/<os>` branch inside
// every workspace, so it lives in ~/.gojo/settings.json and never in a shared
// domain.json. An empty value means "use the OS account".
function settingsUsername() {
  return readGojoSettings().username || '';
}

function usernameOverride(opts = {}) {
  return opts.user ? normalizeUsername(opts.user) : settingsUsername();
}

function rememberUsername(value) {
  const username = normalizeUsername(value);
  if (readGojoSettings().username !== username) updateGojoSettings((settings) => ({ ...settings, username }));
  return username;
}

function usernameSource(opts = {}) {
  if (opts.user) return 'command line (--user)';
  if (settingsUsername()) return `${gojoSettingsFile()} (username)`;
  return 'detected from the operating system (gojo settings set username to change it)';
}

function rawDomain(ws) {
  const file = domainFile(ws);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
}

function readDomainLocal(ws) {
  const file = path.join(ws, DOMAIN_LOCAL_FILE);
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
}
function profileDeclaration(ws) {
  const declaration = rawDomain(ws)?.profile;
  if (typeof declaration === 'string') return { name: declaration, source: 'auto' };
  return declaration || null;
}

const DEFAULT_PROFILE = 'base';
const activeProfileName = (ws = workspaceDir()) =>
  profileDeclaration(ws)?.name || cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
const bundledProfileDir = (name) => path.join(HERE, 'profiles', name);
const workspaceProfilesRoot = (ws) => path.join(ws, '.gojo', 'profiles');
const workspaceProfileDir = (ws, name) => path.join(workspaceProfilesRoot(ws), name);
const homeProfileDir = (name) => path.join(gojoConfigHome(), 'profiles', name);
const resolvedProfiles = new Map();
let refreshProfileSources = false;

function copyProfileContents(source, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const sourceReal = fs.realpathSync(source);
  fs.cpSync(source, dest, {
    recursive: true,
    dereference: true,
    filter: (item) => {
      const rel = path.relative(source, item);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.some((part) => ['.git', '.env', 'logs', 'mcp-servers', '__pycache__'].includes(part))) return false;
      // Links are dereferenced, so one pointing outside the profile (e.g. at
      // ~/.ssh) would copy foreign files into the profile cache: skip it.
      let real;
      try { real = fs.realpathSync(item); } catch { warn(`profile ${source}: skipped dangling link ${rel}`); return false; }
      if (!isWithin(sourceReal, real)) { warn(`profile ${source}: skipped ${rel} (links outside the profile)`); return false; }
      return true;
    },
  });
}

function namedProfile(ws, name) {
  // The workspace's own environments win: a workspace can carry several and switch.
  if (ws) {
    const own = workspaceProfileDir(ws, name);
    if (fs.existsSync(path.join(own, 'gojo.json'))) return { dir: own, info: { kind: 'workspace', commit: null } };
  }
  const bundled = bundledProfileDir(name);
  if (fs.existsSync(path.join(bundled, 'gojo.json'))) return { dir: bundled, info: { kind: 'bundled', commit: null } };
  const home = homeProfileDir(name);
  if (fs.existsSync(path.join(home, 'gojo.json'))) return { dir: home, info: { kind: 'home', commit: null } };
  return null;
}

function gitProfile(ws, declaration) {
  const name = declaration.name;
  const repository = assertGitSource(declaration.source, `profile ${name}`);
  const ref = declaration.ref || 'HEAD';
  const refProblem = gitRefProblem(ref);
  if (refProblem) fail(`profile ${name}: ref ${refProblem}`);
  const lock = readDomainLock(ws, false);
  const locked = !refreshProfileSources && lock?.profile?.name === name &&
    lock.profile.source === 'git' && lock.profile.ref === ref ? assertCommit(lock.profile.commit, 'domain.lock.json profile.commit') : null;
  const sourceKey = `${repository}#${ref}`;
  const slug = `${name}-${crypto.createHash('sha256').update(sourceKey).digest('hex').slice(0, 12)}`;
  const stage = path.join(stateDir(), 'profile-sources', slug);

  if (locked) {
    const cache = path.join(gojoConfigHome(), 'cache', 'profiles', locked);
    if (fs.existsSync(path.join(cache, 'gojo.json'))) {
      return { dir: cache, info: { kind: 'git', commit: locked, ref } };
    }
    if (!fs.existsSync(path.join(stage, '.git'))) {
      fs.rmSync(stage, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(stage), { recursive: true });
      const clone = spawnSync('git', ['clone', '--no-checkout', '--', repository, stage], { encoding: 'utf8' });
      if (clone.status !== 0) fail(`could not clone profile ${name}: ${maskTextUrls((clone.stderr || '').trim().slice(-400))}`);
    }
    if (spawnSync('git', ['-C', stage, 'cat-file', '-e', `${locked}^{commit}`], { encoding: 'utf8' }).status !== 0) {
      const fetch = spawnSync('git', ['-C', stage, 'fetch', '--depth', '1', '--', 'origin', locked], { encoding: 'utf8' });
      if (fetch.status !== 0) fail(`locked profile commit ${locked} is unavailable: ${(fetch.stderr || '').trim().slice(-400)}`);
    }
    const checkout = spawnSync('git', ['-C', stage, 'checkout', '--detach', locked], { encoding: 'utf8' });
    if (checkout.status !== 0) fail(`could not check out locked profile ${name}: ${(checkout.stderr || '').trim().slice(-400)}`);
  } else if (fs.existsSync(path.join(stage, '.git'))) {
    const fetch = spawnSync('git', ['-C', stage, 'fetch', '--depth', '1', '--', 'origin', ref], { encoding: 'utf8' });
    if (fetch.status !== 0) fail(`could not fetch profile ${name}: ${(fetch.stderr || '').trim().slice(-400)}`);
    const reset = spawnSync('git', ['-C', stage, 'reset', '--hard', 'FETCH_HEAD'], { encoding: 'utf8' });
    if (reset.status !== 0) fail(`could not update profile ${name}: ${(reset.stderr || '').trim().slice(-400)}`);
  } else {
    fs.mkdirSync(path.dirname(stage), { recursive: true });
    const args = ['clone', '--depth', '1'];
    if (declaration.ref) args.push('--branch', ref);
    args.push('--', repository, stage);
    const clone = spawnSync('git', args, { encoding: 'utf8' });
    if (clone.status !== 0) fail(`could not clone profile ${name}: ${maskTextUrls((clone.stderr || '').trim().slice(-400))}`);
  }

  const commit = assertCommit(repositoryHead(stage), `profile ${name} HEAD`);
  if (!fs.existsSync(path.join(stage, 'gojo.json'))) fail(`Git profile ${name} has no gojo.json at its repository root`);
  const cache = path.join(gojoConfigHome(), 'cache', 'profiles', commit);
  if (!fs.existsSync(path.join(cache, 'gojo.json'))) {
    fs.rmSync(cache, { recursive: true, force: true });
    copyProfileContents(stage, cache);
  }
  return { dir: cache, info: { kind: 'git', commit, ref } };
}

function resolveProfile(ws = workspaceDir()) {
  const key = path.resolve(ws);
  const cached = resolvedProfiles.get(key);
  if (cached && cached.refresh === refreshProfileSources) return cached;
  const declaration = profileDeclaration(ws) || { name: activeProfileName(ws), source: 'auto' };
  // The name becomes a directory under several roots; never a path.
  if (!simpleName(declaration.name)) fail(`profile name ${JSON.stringify(declaration.name)} must be a simple name`);
  let resolved;
  if (declaration.source === 'auto') {
    resolved = namedProfile(ws, declaration.name) ||
      fail(`unknown gojo profile '${declaration.name}'; create it with 'gojo profile create ${declaration.name}' or install it under ${homeProfileDir(declaration.name)}`);
  } else if (declaration.source === 'bundled') {
    const dir = bundledProfileDir(declaration.name);
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`unknown bundled profile '${declaration.name}'`);
    resolved = { dir, info: { kind: 'bundled', commit: null } };
  } else if (declaration.source === 'home') {
    const dir = homeProfileDir(declaration.name);
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`home profile '${declaration.name}' is missing at ${dir}`);
    resolved = { dir, info: { kind: 'home', commit: null } };
  } else if (declaration.source === 'workspace') {
    const dir = safeDomainPath(ws, declaration.path || '.gojo/profile', 'profile.path');
    if (!fs.existsSync(path.join(dir, 'gojo.json'))) fail(`workspace profile '${declaration.name}' is missing at ${dir}`);
    resolved = { dir, info: { kind: 'workspace', commit: null } };
  } else {
    resolved = gitProfile(ws, declaration);
  }
  const problems = profilePackageProblems(resolved.dir);
  if (problems.length) fail(`invalid profile at ${resolved.dir}:\n  - ${problems.join('\n  - ')}`);
  const result = { ...resolved, refresh: refreshProfileSources };
  resolvedProfiles.set(key, result);
  return result;
}

const activeProfileDir = (ws = workspaceDir()) => resolveProfile(ws).dir;
const activeProfileInfo = (ws = workspaceDir()) => resolveProfile(ws).info;
const profileAsset = (rel, ws = workspaceDir()) => path.join(activeProfileDir(ws), rel);

function deepMerge(base, override) {
  if (Array.isArray(override)) return override;
  if (!override || typeof override !== 'object') return override === undefined ? base : override;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(override)) out[k] = deepMerge(out[k], v);
  return out;
}

// ── shared-content trust ────────────────────────────────────────────────────
// The context deliberately uses the same fallbacks as the real sync path. Git
// plugin resolutions come from the prepare phase; without them collection
// fails closed instead of trusting a mutable ref.
function trustProfile(ws, { migration = false } = {}) {
  const declaration = profileDeclaration(ws) || { name: activeProfileName(ws), source: 'auto' };
  const gitBacked = !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source);
  if (migration && gitBacked) {
    // Upgrade migration is inspection-only: use an already locked/cached Git
    // profile, never fetch whatever the shared ref points at now.
    const locked = readDomainLock(ws, false)?.profile;
    const commit = locked?.name === declaration.name && locked.source === 'git' && locked.ref === (declaration.ref || 'HEAD')
      ? locked.commit : null;
    const dir = commit ? path.join(gojoConfigHome(), 'cache', 'profiles', commit) : '';
    if (!dir || !fs.existsSync(path.join(dir, 'gojo.json'))) {
      fail(`Git profile ${declaration.name} is not resolved in the local cache`);
    }
    return { name: declaration.name, kind: 'git', dir, ref: declaration.ref || 'HEAD', commit, url: declaration.source };
  }
  const resolved = resolveProfile(ws);
  return {
    name: declaration.name, kind: resolved.info.kind, dir: resolved.dir,
    ref: resolved.info.ref || undefined, commit: resolved.info.commit || undefined,
    url: gitBacked ? declaration.source : undefined,
  };
}

function trustContext(ws, opts = invocationOptions, extras = {}) {
  const raw = rawDomain(ws) || {};
  return {
    workspace: path.resolve(ws),
    profile: trustProfile(ws, extras),
    domain: deepMerge(raw, readDomainLocal(ws)),
    catalog: { file: environmentCatalogFile(ws) },
    plugins: pluginConfig(ws),
    selectedRoutes: manifestMcps(ws),
    secrets: Object.values(readSecrets()),
    pluginResolutions: extras.pluginResolutions || preparedPluginSurfaces.get(path.resolve(ws)) || stagedPluginResolutions(ws),
    options: { noPlugins: Boolean(opts.noPlugins), noMcp: Boolean(opts.noMcp) },
  };
}

async function askTrust(lines, question) {
  for (const line of lines) process.stderr.write(`${line}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question(`${question} `); } finally { rl.close(); }
}

const trustGateOptions = (opts) => ({
  stateDir: stateDir(), cliVersion: VERSION,
  trustFlag: Boolean(opts.trust), interactive: canPrompt({ json: Boolean(opts.json) }),
  json: Boolean(opts.json), ask: askTrust,
  print: (line) => process.stderr.write(`${line}\n`),
});

async function gateWorkspaceTrust(ws, opts = invocationOptions, extras = {}) {
  ensureTrustPluginPreparation(ws, opts);
  if (opts.recordCreationTrust) {
    const surface = collectTrustSurface(trustContext(ws, opts, extras));
    if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
    recordTrust({ stateDir: stateDir(), surface, trustedBy: opts.trust ? 'flag' : 'new', cliVersion: VERSION });
    return assertStillTrusted(trustContext(ws, opts, extras), { stateDir: stateDir() });
  }
  try {
    return await assertTrusted(trustContext(ws, opts, extras), trustGateOptions(opts));
  } catch (e) {
    if (opts.resume && e instanceof TrustError && e.trustCode === 'changed') {
      throw new TrustError(resumeChangedMessage(e.comparison?.workspace || path.resolve(ws)), 'changed', { comparison: e.comparison });
    }
    throw e;
  }
}

function assertWorkspaceStillTrusted(ws, opts = invocationOptions, extras = {}) {
  return assertStillTrusted(trustContext(ws, opts, extras), { stateDir: stateDir() });
}

function runTrustMigration(cmd) {
  if (!cmd || cmd === 'hook' || guardedInvocation) return;
  const settings = readGojoSettings();
  const entries = workspaceEntries(settings);
  const candidates = migrationCandidates(settings, entries.map((entry) => entry.path));
  if (!candidates.firstRun && !candidates.paths.length) return;
  const byPath = new Map(entries.map((entry) => [path.resolve(entry.path), entry.name]));
  if (!candidates.firstRun) {
    // A pending path is not a second chance to bless whatever content appeared
    // after upgrade. Only the initial snapshot may auto-record; later retries
    // merely drop gone paths and keep asking for explicit review.
    const pending = candidates.paths.filter((workspace) => {
      try { return fs.statSync(workspace).isDirectory(); } catch { return false; }
    });
    for (const workspace of pending) {
      const name = byPath.get(path.resolve(workspace)) || path.basename(workspace);
      warn(migrationPendingWarning(name, 'explicit review is required after the initial upgrade migration'));
    }
    if (pending.length !== candidates.paths.length) {
      updateGojoSettings((current) => nextMigrationSettings(current, { pending }));
    }
    return;
  }
  const migrated = migrateExistingWorkspaces({
    stateDir: stateDir(), cliVersion: VERSION,
    candidates: candidates.paths.map((workspace) => ({
      workspace, name: byPath.get(path.resolve(workspace)) || path.basename(workspace),
      // fail() must throw here: an unavailable profile makes this one
      // workspace pending instead of aborting the whole migration.
      context: () => softly(() => trustContext(workspace, {}, { migration: true })),
    })),
  });
  for (const result of migrated.results) {
    if (result.note) process.stderr.write(`note: ${result.note}\n`);
    if (result.warning) warn(result.warning);
  }
  updateGojoSettings((current) => nextMigrationSettings(current, migrated));
}

const isWithin = (root, target) => {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};

/** realpath of `target`, or of its deepest existing ancestor joined with the rest. */
function realpathLoose(target) {
  let cur = path.resolve(target);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); }
    catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest.reverse());
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function safeDomainPath(ws, value, label, allowAbsolute = false) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} must be a non-empty path`);
  if (allowAbsolute && path.isAbsolute(value)) return path.normalize(value);
  if (path.isAbsolute(value)) fail(`${label} must be relative to the workspace (use domain.local.json for machine paths)`);
  const root = path.resolve(ws);
  const resolved = path.resolve(root, value);
  if (!isWithin(root, resolved)) fail(`${label} escapes the workspace`);
  // Lexical containment is not enough: a tracked symlink inside the workspace
  // (e.g. repos -> ../..) must not redirect writes outside it.
  if (!isWithin(realpathLoose(root), realpathLoose(resolved))) fail(`${label} escapes the workspace through a symbolic link`);
  return resolved;
}

/**
 * Refuse to write at `target` when any existing path component strictly below
 * `root` (including `target` itself) is a symbolic link, and verify that the
 * realpath stays inside `root`. `root` itself may be reached through links.
 */
function assertNoSymlinkBelow(root, target, label) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  if (!isWithin(base, full)) fail(`${label}: ${full} is outside ${base}`);
  let cur = base;
  for (const part of path.relative(base, full).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); }
    catch (e) { if (e.code === 'ENOENT') break; throw e; }
    if (st.isSymbolicLink()) fail(`${label}: ${cur} is a symbolic link; refusing to write through it`);
  }
  if (!isWithin(realpathLoose(base), realpathLoose(full))) fail(`${label}: ${full} resolves outside ${base}`);
  return full;
}

/** A relative path that stays inside its base: no absolute, no '..', no empty segments. */
function containedRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) return false;
  if (path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((part) => part !== '..' && part !== '') || value === '.';
}

const SIMPLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const simpleName = (value) => typeof value === 'string' && SIMPLE_NAME_RE.test(value) && value !== '.' && value !== '..';

// ── Git sources ─────────────────────────────────────────────────────────────
// Every repository URL gojo hands to Git comes from shared, possibly untrusted
// files (domain.json, profile plugins.json). Only plain transports are allowed:
// https, ssh, scp-like user@host:path, and local paths/file:// (with a warning).
const warnedLocalSources = new Set();

/**
 * Mask the secret-bearing parts of a URL before it reaches any output: the
 * userinfo becomes '***' and every query-string value becomes '***'. Error and
 * warning paths must always pass URLs through this.
 */
function maskGitUrl(url) {
  const s = String(url ?? '');
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) return s; // scp-like and plain paths carry no password
  let u;
  try { u = new URL(s); } catch { return '<unparseable URL>'; }
  if (u.username || u.password) { u.username = '***'; u.password = u.password ? '***' : ''; }
  for (const key of [...new Set(u.searchParams.keys())]) u.searchParams.set(key, '***');
  return u.toString();
}

/** maskGitUrl for every URL-looking token inside free text (e.g. Git stderr). */
function maskTextUrls(text) {
  return String(text ?? '').replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"`<>]+/g, (m) => maskGitUrl(m));
}

/** maskTextUrls applied to every string in a JSON-like value (plan/report output). */
function maskDeepUrls(value) {
  if (typeof value === 'string') return maskTextUrls(value);
  if (Array.isArray(value)) return value.map(maskDeepUrls);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeepUrls(v)]));
  }
  return value;
}

// Query parameters that conventionally smuggle credentials (?access_token=…).
const CREDENTIAL_QUERY_RE = /token|secret|key|password|sig|credential/i;

function gitSourceProblem(url) {
  if (typeof url !== 'string' || !url.trim()) return 'must be a non-empty string';
  if (url.startsWith('-')) return "must not start with '-'";
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(url)) return 'must not use a Git remote helper (<transport>::)';
  if (/[\s\0-\x1f\x7f]/.test(url)) return 'must not contain whitespace or control characters';
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(url)?.[1]?.toLowerCase();
  if (scheme) {
    if (!['https', 'ssh', 'file'].includes(scheme)) return `transport ${scheme}:// is not allowed (use https, ssh or file)`;
    let parsed;
    try { parsed = new URL(url); } catch { return 'is not a valid URL'; }
    if (scheme === 'file') {
      if (parsed.username || parsed.password) return 'file:// URLs must not embed credentials';
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return 'file:// URLs must reference a local absolute path, not a remote host';
      if (!parsed.pathname.startsWith('/')) return 'file:// URLs must reference an absolute local path';
      if (parsed.search || parsed.hash) return 'file:// URLs must not carry a query string or fragment';
      return 'file';
    }
    if (parsed.password || (scheme === 'https' && parsed.username)) return 'must not embed credentials';
    for (const key of parsed.searchParams.keys()) {
      if (CREDENTIAL_QUERY_RE.test(key)) return `must not carry credentials in the query string (remove '${key}'; the value is not shown)`;
    }
    if (!parsed.hostname) return 'needs a host';
    return null;
  }
  const scp = /^(?:([A-Za-z0-9._~-]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*):(.+)$/.exec(url);
  if (scp && !/^[A-Za-z]$/.test(scp[2])) { // C:\path is a Windows drive, not a host
    if (scp[3].startsWith('-')) return "path must not start with '-'";
    return null;
  }
  return 'file'; // a local path
}

/**
 * Compare an existing clone's `remote.origin.url` with the URL domain.json
 * declares: trailing '/' and '.git' are ignored, local paths compare by real
 * path (relative declarations resolve against the workspace) and equivalent
 * https/ssh/scp-like forms compare by host and path. A mismatch is reported,
 * never repaired - gojo does not rewrite a remote.
 */
function gitOriginUrl(dest) {
  const r = spawnSync('git', ['-C', dest, 'config', '--local', '--get', 'remote.origin.url'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return (r.stdout || '').trim() || null;
}

function normalizeOriginUrl(url, base) {
  let s = String(url || '').trim();
  if (!s) return '';
  let local = null;
  if (/^file:\/\//i.test(s)) { try { local = fileURLToPath(s); } catch { return `raw:${s}`; } }
  else if (gitSourceProblem(s) === 'file') local = s;
  if (local !== null) {
    const p = path.isAbsolute(local) ? local : path.join(base || process.cwd(), local);
    return `local:${realpathLoose(p)}`;
  }
  s = s.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(s);
  if (scheme) {
    let host = scheme[2].replace(/^[^@]*@/, '').toLowerCase(); // drop userinfo
    if (scheme[1].toLowerCase() === 'ssh') host = host.replace(/:22$/, '');
    return `remote:${host}${(scheme[3] || '').replace(/\/+$/, '')}`;
  }
  const scp = /^(?:[A-Za-z0-9._~-]+@)?([A-Za-z0-9][A-Za-z0-9.-]*):(.+)$/.exec(s);
  if (scp && !/^[A-Za-z]$/.test(scp[1])) return `remote:${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return `raw:${s}`;
}

/**
 * The origin of an existing clone that disagrees with domain.json. `missing`
 * marks a clone with no origin remote (informational: cp'd fixtures and
 * local-only repos have none); anything else is a real mismatch.
 */
function repositoryOriginProblem(ws, repo, dest) {
  if (!repo.repo) return null; // a path-only declaration has no URL to verify
  const actual = gitOriginUrl(dest);
  const declared = normalizeOriginUrl(repo.repo, ws);
  if (!actual) return { path: repo.path, missing: true, text: 'no origin remote to verify against domain.json' };
  if (normalizeOriginUrl(actual, ws) === declared) return null;
  return { path: repo.path, missing: false, text: `origin ${maskGitUrl(actual)} does not match domain.json (${maskGitUrl(repo.repo)})` };
}

function existingRepositoryOriginProblems(ws, domain) {
  const problems = [];
  for (const repo of declaredRepositories(domain)) {
    if (!repo.repo) continue;
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest) || !fs.existsSync(path.join(dest, '.git'))) continue;
    const problem = repositoryOriginProblem(ws, repo, dest);
    if (problem) problems.push(problem);
  }
  return problems;
}

function assertGitSource(url, label) {
  const problem = gitSourceProblem(url);
  if (problem === 'file') {
    if (!warnedLocalSources.has(url)) {
      warnedLocalSources.add(url);
      warn(`${label} uses a local/file repository (${maskGitUrl(url)}); fine for tests and mirrors, not for shared workspaces`);
    }
    return url;
  }
  if (problem) fail(`${label}: repository URL ${problem}`);
  return url;
}

/** A branch/tag name gojo passes to Git: no option-looking or path-escaping values. */
function gitRefProblem(ref) {
  if (typeof ref !== 'string' || !ref) return 'must be a non-empty string';
  if (ref.startsWith('-')) return "must not start with '-'";
  if (!/^[A-Za-z0-9._\/@+-]+$/.test(ref) || ref.includes('..') || ref.includes('@{') || ref.endsWith('/') || ref.endsWith('.lock')) {
    return 'is not a valid Git ref name';
  }
  return null;
}

const COMMIT_RE = /^[0-9a-f]{40,64}$/;
function assertCommit(commit, label) {
  if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) fail(`${label}: '${commit}' is not a full commit id`);
  return commit;
}

// ── domain.json structural validation (stdlib subset of JSON Schema) ───────
// Supports exactly the keywords domain.schema.json uses; an unknown keyword is
// a packaging error, so a schema change can never be silently unenforced.
const SCHEMA_ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'default', '$comment', 'examples', '$defs']);
const SCHEMA_KEYWORDS = new Set(['type', 'const', 'enum', 'pattern', 'minLength', 'required', 'properties',
  'additionalProperties', 'items', 'anyOf', 'allOf', 'if', 'then', 'else', '$ref']);

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function schemaErrors(value, schema, root, at = '') {
  const errors = [];
  const where = at || '/';
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.has(key) && !SCHEMA_ANNOTATIONS.has(key)) throw new Error(`domain.schema.json uses unsupported keyword '${key}' at ${where}`);
  }
  if (schema.$ref) {
    if (!schema.$ref.startsWith('#/')) throw new Error(`domain.schema.json: unsupported $ref ${schema.$ref}`);
    const target = schema.$ref.slice(2).split('/').reduce((node, part) => node?.[part], root);
    if (!target) throw new Error(`domain.schema.json: unresolved $ref ${schema.$ref}`);
    errors.push(...schemaErrors(value, target, root, at));
  }
  const type = jsonType(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => t === type || (t === 'number' && type === 'integer'));
    if (!ok) { errors.push(`${where}: must be ${types.join(' or ')}`); return errors; }
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) errors.push(`${where}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
    errors.push(`${where}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  }
  if (type === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where}: must not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${where}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  }
  if (type === 'object') {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(`${where}: missing required property '${key}'`);
    const props = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      const childAt = `${at}/${key}`;
      if (Object.hasOwn(props, key)) errors.push(...schemaErrors(child, props[key], root, childAt));
      else if (schema.additionalProperties === false) errors.push(`${where}: unexpected property '${key}'`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...schemaErrors(child, schema.additionalProperties, root, childAt));
      }
    }
  }
  if (type === 'array' && schema.items) value.forEach((item, i) => errors.push(...schemaErrors(item, schema.items, root, `${at}/${i}`)));
  if (schema.anyOf) {
    const branches = schema.anyOf.map((s) => schemaErrors(value, s, root, at));
    if (!branches.some((b) => !b.length)) errors.push(...branches.reduce((a, b) => (b.length < a.length ? b : a)));
  }
  for (const s of schema.allOf || []) errors.push(...schemaErrors(value, s, root, at));
  if (schema.if) {
    const branch = schemaErrors(value, schema.if, root, at).length ? schema.else : schema.then;
    if (branch) errors.push(...schemaErrors(value, branch, root, at));
  }
  return errors;
}

let domainSchemaCache = null;
function domainSchemaProblems(doc) {
  if (!domainSchemaCache) {
    const file = path.join(HERE, 'domain.schema.json');
    domainSchemaCache = readJsonStrict(file, null) || fail(`packaged ${file} is missing; reinstall gojo`);
  }
  try { return schemaErrors(doc, domainSchemaCache, domainSchemaCache); }
  catch (e) { return fail(e.message); }
}

// Paths a declared repository/context/root may never occupy: gojo's own state
// and the domain contract files.
const RESERVED_TOP_LEVEL = ['.git', '.gojo', '.claude', '.claude-home', '.agent-workspace', '.mcp.json', '.gitignore',
  '.gitmodules', DOMAIN_FILE, DOMAIN_LOCAL_FILE, DOMAIN_LOCK_FILE, 'domain.schema.json', DOMAIN_LOCK_SCHEMA_FILE];

function reservedDestinationProblem(ws, resolved, worktreeRoot) {
  const root = path.resolve(ws);
  if (resolved === root) return 'is the workspace root';
  const first = path.relative(root, resolved).split(path.sep)[0].toLowerCase();
  if (RESERVED_TOP_LEVEL.some((r) => r.toLowerCase() === first)) return `is inside gojo's reserved '${first}'`;
  if (worktreeRoot && isWithin(path.resolve(worktreeRoot), resolved)) return 'is inside worktrees.root';
  return null;
}

/** Semantic checks schema validation cannot express. */
function validateDomainSemantics(ws, raw, local, domain) {
  if (raw.worktrees?.root !== undefined && path.isAbsolute(String(raw.worktrees.root))) {
    fail(`${domainFile(ws)}: worktrees.root must be relative to the workspace; put a machine path in ${DOMAIN_LOCAL_FILE}`);
  }
  if (local.worktrees?.root !== undefined && typeof local.worktrees.root !== 'string') fail(`${DOMAIN_LOCAL_FILE}: worktrees.root must be a string`);
  const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', path.isAbsolute(String(local.worktrees?.root || '')));
  if (!path.isAbsolute(String(domain.worktrees.root))) {
    const problem = reservedDestinationProblem(ws, worktreeRoot, null);
    if (problem) fail(`worktrees.root ${problem}`);
  }
  for (const [label, value] of [['repositories.root', domain.repositories.root], ['context.source', domain.context.source]]) {
    const problem = reservedDestinationProblem(ws, safeDomainPath(ws, value, label), worktreeRoot);
    if (problem) fail(`${label} ${problem}`);
  }
  const seen = new Set();
  for (const item of repositoryEntries(domain)) {
    const repo = normalizeRepo(item);
    const dest = safeDomainPath(ws, repo.path, `repository path ${repo.path}`);
    const problem = reservedDestinationProblem(ws, dest, worktreeRoot);
    if (problem) fail(`repository path ${repo.path} ${problem}`);
    if (seen.has(dest)) fail(`repository path ${repo.path} is declared twice`);
    seen.add(dest);
    if (repo.repo !== undefined) assertGitSource(repo.repo, `repository ${repo.path}`);
    if (repo.ref !== undefined) { const p = gitRefProblem(repo.ref); if (p) fail(`repository ${repo.path}: ref ${p}`); }
  }
  // Artifacts and the tasks repository are submodules of the workspace
  // itself: they may not share or nest with the wiki, a declared repository,
  // the agent context folder or each other.
  const sharedDests = [];
  for (const key of SHARED_FOLDERS) {
    const entry = domain[key];
    const dest = safeDomainPath(ws, entry.path, `${key}.path`);
    const problem = reservedDestinationProblem(ws, dest, worktreeRoot);
    if (problem) fail(`${key}.path ${problem}`);
    for (const other of [...seen, safeDomainPath(ws, domain.context.source, 'context.source'), ...sharedDests]) {
      if (isWithin(other, dest) || isWithin(dest, other)) {
        fail(`${key}.path ${entry.path} overlaps the wiki, a declared repository, context.source or another shared folder`);
      }
    }
    sharedDests.push(dest);
    if (entry.repo !== undefined) assertGitSource(entry.repo, key);
    if (entry.ref !== undefined) { const p = gitRefProblem(entry.ref); if (p) fail(`${key}: ref ${p}`); }
  }
  const declaration = profileDeclaration(ws);
  if (declaration && !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source)) {
    assertGitSource(declaration.source, `profile ${declaration.name}`);
    if (declaration.ref !== undefined) { const p = gitRefProblem(declaration.ref); if (p) fail(`profile ${declaration.name}: ref ${p}`); }
  }
  for (const src of raw.mcp?.bundleSources || []) {
    if (src && typeof src.repository === 'string') assertGitSource(src.repository, 'mcp.bundleSources');
  }
  for (const item of domain.skills || []) {
    if (item.source === 'apm' && String(item.package).startsWith('-')) fail(`APM package '${item.package}' must not start with '-'`);
  }
}

function validateDomainLocal(local) {
  if (!local || typeof local !== 'object' || Array.isArray(local)) fail(`${DOMAIN_LOCAL_FILE} must contain a JSON object`);
  // mcp.servers is the per-machine connector selection; arrays replace whole
  // (deepMerge), so a local subset becomes the effective selection everywhere.
  const allowed = { worktrees: ['root'], runtime: ['target'], mcp: ['enabled', 'gateway', 'servers'] };
  for (const [key, value] of Object.entries(local)) {
    if (!allowed[key]) fail(`${DOMAIN_LOCAL_FILE}: '${key}' is shared state; put it in domain.json`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${DOMAIN_LOCAL_FILE}: '${key}' must be an object`);
    for (const nested of Object.keys(value)) {
      if (!allowed[key].includes(nested)) fail(`${DOMAIN_LOCAL_FILE}: '${key}.${nested}' is not an allowed machine override`);
    }
  }
}

function loadDomain(ws = workspaceDir(), required = true) {
  const raw = rawDomain(ws);
  if (!raw) {
    if (required) fail(`no domain.json in ${ws}; run 'gojo init' in that directory, 'gojo clone <workspace-repository>', or add one from domain.example.json`);
    return null;
  }
  if (raw.schemaVersion !== 1) fail(`${domainFile(ws)}: schemaVersion must be 1`);
  const structural = domainSchemaProblems(raw);
  if (structural.length) fail(`${domainFile(ws)} does not match domain.schema.json:\n  - ${structural.join('\n  - ')}`);
  const declaration = profileDeclaration(ws);
  if (!declaration || !/^[A-Za-z0-9._-]+$/.test(declaration.name || '')) fail(`${domainFile(ws)}: profile must be a simple name or a named source object`);
  if (declaration.source === 'workspace') safeDomainPath(ws, declaration.path || '.gojo/profile', 'profile.path');
  if (!['auto', 'bundled', 'home', 'workspace'].includes(declaration.source) && typeof declaration.source !== 'string') {
    fail(`${domainFile(ws)}: invalid profile source`);
  }
  if (!['auto', 'bundled', 'home', 'workspace'].includes(declaration.source) && !declaration.source.trim()) {
    fail(`${domainFile(ws)}: Git profile source must be non-empty`);
  }
  for (const problem of bundleSourceProblems(raw.mcp?.bundleSources, 'domain.json mcp.bundleSources')) fail(`${domainFile(ws)}: ${problem}`);
  const profileDir = activeProfileDir(ws);
  if (!fs.existsSync(path.join(profileDir, 'gojo.json'))) fail(`unknown gojo profile '${raw.profile}' (${profileDir} is missing)`);
  const local = readDomainLocal(ws);
  validateDomainLocal(local);
  const domain = deepMerge({
    repositories: { root: 'repos', items: [], submodules: true },
    context: { source: 'docs' },
    skills: [
      { source: 'local', path: '.gojo/skills', target: 'skills' },
      { source: 'local', path: '.gojo/hooks', target: 'hooks' },
    ],
    mcp: { enabled: false, servers: [] },
    worktrees: { root: '.worktrees', layout: '{group}/{repo}/{task}' },
    runtime: { target: 'host' },
  }, deepMerge(raw, local));
  normalizeWikiAndArtifacts(ws, domain);
  // Validate every path before any command can write through it.
  validateDomainSemantics(ws, raw, local, domain);
  for (const item of domain.skills || []) {
    if (!['local', 'apm'].includes(item.source)) fail(`unsupported skill source '${item.source}'`);
    if (item.source === 'local') {
      safeDomainPath(ws, item.path, `skills path ${item.path}`);
      if (!['skills', 'hooks', 'claude'].includes(item.target || 'skills')) fail(`unsupported local asset target '${item.target}'`);
    } else if (typeof item.package !== 'string' || !item.package.trim()) {
      fail('APM skill entries require a non-empty package');
    }
  }
  const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  if (worktreeRoot === path.resolve(ws)) fail('worktrees.root must not be the workspace root');
  for (const item of repositoryEntries(domain)) {
    safeDomainPath(ws, typeof item === 'string' ? item : item.path, 'repository path');
  }
  return domain;
}

/**
 * The wiki is the workspace's human-first Markdown documentation: a folder
 * tracked by the workspace repository, or its own repository (wiki.repo)
 * cloned and locked like any declared repository. Artifacts (HTML and
 * Markdown outputs) are a Git submodule of the workspace (artifacts.repo).
 */
function normalizeWikiAndArtifacts(ws, domain) {
  const listed = domain.repositories.wiki || [];
  if (listed.length > 1) fail(`${domainFile(ws)}: declare one wiki, as the top-level "wiki" object`);
  if (listed.length && domain.wiki) fail(`${domainFile(ws)}: the wiki is declared twice; keep only the top-level "wiki" object`);
  const wiki = domain.wiki || (listed.length ? normalizeRepo(listed[0]) : {});
  domain.wiki = { ...wiki, path: wiki.path || 'wiki' };
  delete domain.repositories.wiki;
  for (const key of SHARED_FOLDERS) domain[key] = { ...(domain[key] || {}), path: domain[key]?.path || key };
}

/** Top-level folders that are Git submodules of the workspace when they declare a repo. */
const SHARED_FOLDERS = ['artifacts', 'tasks'];

/** The wiki (when it is a repository declaration) followed by repositories.items. */
function repositoryEntries(domain) {
  return [...(domain.wiki ? [domain.wiki] : []), ...(domain.repositories?.items || [])];
}

const IGNORED_SUBMODULES_TEXT = 'repositories[].submodules is ignored: nested submodules are not supported; remove it from domain.json';

/** True when any repository (or the wiki) still carries the removed per-repository submodules field. */
function ignoredRepositorySubmodules(domain) {
  return repositoryEntries(domain).map(normalizeRepo).some((repo) => repo && typeof repo === 'object' && Object.hasOwn(repo, 'submodules'));
}

const slashPath = (p) => `/${String(p).replace(/^\/+|\/+$/g, '')}/`;

function ensureIgnoreRules(file, rules) {
  // A tracked symlink (e.g. .gitignore -> ~/.bashrc) must not be appended through.
  try { if (fs.lstatSync(file).isSymbolicLink()) { warn(`${file} is a symbolic link; not editing it`); return; } } catch { /* absent */ }
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = text.split(/\r?\n/);
  const missing = rules.filter((r) => !lines.includes(r));
  if (!missing.length) return;
  if (text && !text.endsWith('\n')) text += '\n';
  if (!text.includes('# gojo: generated local state')) text += '# gojo: generated local state\n';
  text += `${missing.join('\n')}\n`;
  fs.writeFileSync(file, text);
}

function localWorktreePath(ws, domain) {
  if (!domain?.worktrees?.root) return null;
  const root = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  const rel = path.relative(path.resolve(ws), root);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

function domainIgnoreRules(domain, ws = workspaceDir()) {
  if (!domain) return DOMAIN_IGNORES;
  // Inventory-only workspaces ignore their clones; in submodule mode the clones
  // are submodules of the workspace and must stay visible to Git, like artifacts.
  const extra = domain.repositories?.submodules === false
    ? repositoryEntries(domain).map(normalizeRepo).filter((r) => r.repo).map((r) => slashPath(r.path))
    : [];
  // Unconfigured artifacts stay machine-local; a configured artifacts
  // submodule must stay visible to Git so its gitlink can be tracked.
  for (const key of SHARED_FOLDERS) if (domain[key] && !domain[key].repo) extra.push(slashPath(domain[key].path));
  const worktree = localWorktreePath(ws, domain);
  if (worktree) extra.push(`/${worktree.replace(/^\/+|\/+$/g, '')}/`);
  return [...new Set([...DOMAIN_IGNORES, ...extra])];
}

function removeIgnoreRules(file, rules) {
  // Exact-line removal only, and never through a symlink.
  try { if (fs.lstatSync(file).isSymbolicLink()) return; } catch { return; }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const kept = lines.filter((line) => !rules.includes(line.replace(/\r$/, '')));
  if (kept.length !== lines.length) fs.writeFileSync(file, kept.join('\n'));
}

function ensureDomainIgnores(ws, domain = null) {
  const rules = domainIgnoreRules(domain, ws);
  const stale = [
    ...SHARED_FOLDERS.filter((key) => domain?.[key]?.repo).map((key) => slashPath(domain[key].path)),
    ...(domain && domain.repositories?.submodules !== false
      ? repositoryEntries(domain).map(normalizeRepo).filter((r) => r.repo).map((r) => slashPath(r.path)) : []),
  ];
  ensureIgnoreRules(path.join(ws, '.gitignore'), rules);
  if (stale.length) removeIgnoreRules(path.join(ws, '.gitignore'), stale);
  const gitDir = path.join(ws, '.git');
  if (fs.existsSync(gitDir) && fs.statSync(gitDir).isDirectory()) {
    const info = path.join(gitDir, 'info');
    fs.mkdirSync(info, { recursive: true });
    ensureIgnoreRules(path.join(info, 'exclude'), rules);
    if (stale.length) removeIgnoreRules(path.join(info, 'exclude'), stale);
  }
}

function trackedIgnoredPaths(ws, domain = null) {
  if (!fs.existsSync(path.join(ws, '.git'))) return [];
  const paths = ['.claude', '.worktrees', 'domain.local.json', INCOMPLETE_SETUP_RELATIVE];
  const worktree = localWorktreePath(ws, domain);
  if (worktree) paths.push(worktree);
  const r = spawnSync('git', ['-C', ws, 'ls-files', '-z', '--', ...new Set(paths)], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').split('\0').filter(Boolean) : [];
}

function ensureDomainLayout(ws, domain) {
  for (const dir of [
    safeDomainPath(ws, domain.repositories.root, 'repositories.root'),
    safeDomainPath(ws, domain.context.source, 'context.source'),
    safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true),
    path.join(ws, '.gojo', 'skills'), path.join(ws, '.gojo', 'hooks'), path.join(ws, '.gojo', 'mcp'),
    path.join(ws, '.claude'),
  ]) fs.mkdirSync(dir, { recursive: true });
}


// ── reproducibility contract and domain.lock.json ───────────────────────────
// The lock contains shared resolved inputs only. Local overrides, credentials,
// transcripts, caches and absolute repository source paths never enter it.
const domainLockFile = (ws) => path.join(ws, DOMAIN_LOCK_FILE);

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
  }
  return value;
}
const jsonSha256 = (value) => crypto.createHash('sha256').update(JSON.stringify(canonicalValue(value))).digest('hex');

function readDomainLock(ws, required = false) {
  const file = domainLockFile(ws);
  if (!fs.existsSync(file)) {
    if (required) fail(`missing ${file}; run 'gojo sync --update-lock'`);
    return null;
  }
  let lock;
  try { lock = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`${file} is invalid JSON: ${e.message}`); }
  if (lock?.schemaVersion !== 1) fail(`${file}: schemaVersion must be 1`);
  // lockFormat versions the lock's own layout; locks written before it existed
  // are format 1 and stay readable.
  const format = lock.lockFormat === undefined ? 1 : lock.lockFormat;
  if (!Number.isInteger(format) || format < 1) fail(`${file}: lockFormat must be a positive integer`);
  if (format > LOCK_FORMAT) {
    fail(`${file} uses lockFormat ${format}, but this gojo ${VERSION} reads up to ${LOCK_FORMAT}; upgrade gojo`);
  }
  return { ...lock, lockFormat: format };
}

let warnedLockEngine = false;
/** Engine differences never fail a lock; they are reported once per run. */
function warnLockEngine(lock) {
  if (warnedLockEngine) return;
  warnedLockEngine = true;
  if (lock.lockFormat < LOCK_FORMAT) {
    warn(`domain.lock.json uses lockFormat ${lock.lockFormat} (current ${LOCK_FORMAT}); gojo sync --update-lock upgrades it`);
  } else if (lock.engine?.version && lock.engine.version !== VERSION) {
    warn(`domain.lock.json was written by gojo ${lock.engine.version}; this is gojo ${VERSION}`);
  }
}

function ensureDomainSchemas(ws) {
  for (const name of ['domain.schema.json', DOMAIN_LOCK_SCHEMA_FILE]) {
    const dest = path.join(ws, name);
    if (!fs.existsSync(dest)) fs.copyFileSync(path.join(HERE, name), dest);
  }
}

function domainAssetLocks(ws, domain) {
  const assets = (domain.skills || []).filter((item) => item.source === 'local').map((item) => ({
    path: item.path,
    target: item.target || 'skills',
  }));
  assets.push({ path: domain.context.source, target: 'context' });
  return assets.map((item) => {
    const source = safeDomainPath(ws, item.path, `${item.target} asset path`);
    return {
      ...item,
      // Git does not preserve empty directories; a missing declared source is
      // equivalent to an empty one until sync creates the layout.
      sha256: fs.existsSync(source) ? lockTreeHash(source) : crypto.createHash('sha256').digest('hex'),
    };
  }).sort((a, b) => `${a.path}\0${a.target}`.localeCompare(`${b.path}\0${b.target}`));
}

function lockIdentityProblems(ws, domain, lock) {
  const problems = [];
  const domainHash = jsonSha256(rawDomain(ws));
  if (lock.domainSha256 !== domainHash) problems.push('domain.json changed (run gojo sync --update-lock)');
  // The engine is not content-pinned: a different gojo version only warns.
  // Reproducibility rests on the content hashes below and the repository commits.
  warnLockEngine(lock);
  const profileHash = lockTreeHash(activeProfileDir(ws));
  if (lock.profile?.name !== activeProfileName(ws) || lock.profile?.source !== activeProfileInfo(ws).kind ||
    lock.profile?.commit !== activeProfileInfo(ws).commit || lock.profile?.ref !== (activeProfileInfo(ws).ref || null) ||
    lock.profile?.assetsSha256 !== profileHash) {
    problems.push('profile assets changed (run gojo sync --update-lock)');
  }
  const actualAssets = domainAssetLocks(ws, domain);
  if (JSON.stringify(lock.assets || []) !== JSON.stringify(actualAssets)) {
    problems.push('local context/skill/hook/MCP sources changed (run gojo sync --update-lock)');
  }
  return problems;
}

function packageVersion(spec) {
  if (typeof spec !== 'string') return null;
  const index = spec.lastIndexOf('#');
  return index > 0 && index < spec.length - 1 ? spec.slice(index + 1) : null;
}

function validatePackagePins(ws, domain) {
  for (const item of domain.skills || []) {
    if (item.source === 'apm' && !packageVersion(item.package)) {
      fail(`APM package '${item.package}' must include an immutable #version before a lock can be written`);
    }
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const plugin of pluginConfig().plugins || []) {
      if (plugin.kind === 'apm' && !packageVersion(plugin.package)) {
        fail(`profile APM package '${plugin.package}' must include an immutable #version before a lock can be written`);
      }
    }
  }
}

function packageLocks(ws, domain, previous, resolutions, { allowPending = false } = {}) {
  const result = [];
  for (const item of domain.skills || []) {
    if (item.source !== 'apm') continue;
    result.push({ name: `domain:${item.package}`, source: 'apm', package: item.package, version: packageVersion(item.package) });
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const plugin of pluginConfig().plugins || []) {
      const name = `profile:${plugin.name}`;
      if (plugin.kind === 'apm') {
        result.push({ name, source: 'apm', package: plugin.package, version: packageVersion(plugin.package) });
        continue;
      }
      if (plugin.kind !== 'git-subdir') fail(`unsupported profile plugin kind '${plugin.kind}'`);
      const resolved = resolutions[name] || (previous?.packages || []).find((item) =>
        item.name === name && item.source === 'git' && item.repository === plugin.repo &&
        item.ref === plugin.ref && item.path === (plugin.path || '') && item.commit);
      if (!resolved?.commit) {
        if (allowPending) {
          result.push({
            name, source: 'git', repository: plugin.repo, ref: plugin.ref,
            path: plugin.path || '', pending: true,
          });
          continue;
        }
        fail(`cannot lock ${plugin.name} without a resolved Git commit; run without --no-plugins first`);
      }
      result.push({
        name, source: 'git', repository: plugin.repo, ref: plugin.ref,
        path: plugin.path || '', commit: resolved.commit,
      });
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function declaredRepositories(domain) {
  return repositoryEntries(domain)
    .map(normalizeRepo).filter((repo) => repo.repo)
    .sort((a, b) => a.path.localeCompare(b.path));
}

function gitOutput(repo, args, label) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${label}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
  return (r.stdout || '').trimEnd();
}

function repositoryHead(repo) {
  return gitOutput(repo, ['rev-parse', '--verify', 'HEAD'], `could not resolve repository HEAD in ${repo}`);
}

function repositoryDirty(repo) {
  return gitOutput(repo, ['status', '--porcelain'], `could not inspect repository state in ${repo}`).length > 0;
}

function repositoryLock(ws, repo) {
  const dest = safeDomainPath(ws, repo.path, 'repository path');
  return { commit: repositoryHead(dest), requestedRef: repo.ref || null };
}

function assertLockableRepositories(ws, domain, allowMissing = true, { adopted = new Set() } = {}) {
  for (const repo of declaredRepositories(domain)) {
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest)) {
      if (!allowMissing) fail(`locked repository is missing: ${repo.path}`);
      continue;
    }
    if (!fs.existsSync(path.join(dest, '.git'))) fail(repo.path === domain.wiki?.path ? notClonedMessage('wiki', repo.path) : `cannot lock ${repo.path}: not a Git repository`);
    const origin = repositoryOriginProblem(ws, repo, dest);
    // A lock records what this clone contains, so it must be the declared repository.
    if (origin && !origin.missing) fail(`cannot lock ${repo.path}: ${origin.text}`);
    // Files adopted from the local folder are uncommitted by design; the lock records HEAD.
    if (!adopted.has(repo.path) && repositoryDirty(dest)) fail(`cannot lock ${repo.path}: commit, stash, or remove its uncommitted changes first`);
  }
}

function lockedRepositoryProblems(ws, domain, lock, allowMissing = false) {
  const problems = [];
  const entries = lock?.repositories || {};
  for (const repo of declaredRepositories(domain)) {
    const entry = entries[repo.path];
    if (!entry?.commit) { problems.push(`${repo.path}: no locked commit`); continue; }
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    if (repositoryDestinationMissing(dest)) {
      if (!allowMissing) problems.push(`${repo.path}: repository is missing`);
      continue;
    }
    if (!fs.existsSync(path.join(dest, '.git'))) {
      problems.push(`${repo.path}: ${repo.path === domain.wiki?.path ? notClonedMessage('wiki', repo.path) : 'exists but is not a Git repository'}`);
      continue;
    }
    if (repositoryHead(dest) !== entry.commit) problems.push(`${repo.path}: HEAD differs from domain.lock.json`);
    if (repositoryDirty(dest)) problems.push(`${repo.path}: uncommitted changes`);
    // A clean HEAD from another repository is still the wrong content: fail
    // closed so --frozen cannot bless a clone whose origin was repointed.
    const origin = repositoryOriginProblem(ws, repo, dest);
    if (origin && !origin.missing) problems.push(`${repo.path}: ${origin.text}`);
  }
  for (const key of Object.keys(entries)) {
    if (!declaredRepositories(domain).some((repo) => repo.path === key)) problems.push(`${key}: stale lock entry not declared by domain.json`);
  }
  return problems;
}

function buildDomainLock(ws, domain, previous, resolutions, { allowPendingPlugins = false } = {}) {
  const repositories = {};
  for (const repo of declaredRepositories(domain)) {
    repositories[repo.path] = repositoryLock(ws, repo);
  }
  const raw = rawDomain(ws);
  const runtime = { target: raw.runtime?.target || 'host' };
  if (raw.runtime?.image) runtime.image = raw.runtime.image;
  return {
    $schema: `./${DOMAIN_LOCK_SCHEMA_FILE}`,
    schemaVersion: 1,
    lockFormat: LOCK_FORMAT,
    domainSha256: jsonSha256(raw),
    engine: { version: VERSION },
    profile: {
      name: activeProfileName(ws),
      source: activeProfileInfo(ws).kind,
      ref: activeProfileInfo(ws).ref || null,
      commit: activeProfileInfo(ws).commit,
      assetsSha256: lockTreeHash(activeProfileDir(ws)),
    },
    repositories,
    assets: domainAssetLocks(ws, domain),
    packages: packageLocks(ws, domain, previous, resolutions, { allowPending: allowPendingPlugins }),
    runtime,
  };
}

/**
 * Initialise workspace submodules that are not cloned yet (a fresh `git clone`
 * of a published workspace). Submodules that already exist are left alone: gojo
 * never moves a clone to its gitlink commit and never rewrites its remote.
 * One level only; nested submodules are never initialised.
 */
function syncSubmodules(ws, label = 'workspace') {
  if (!fs.existsSync(path.join(ws, '.gitmodules'))) return;
  const status = spawnSync('git', ['-C', ws, 'submodule', 'status'], { encoding: 'utf8' });
  if (status.status !== 0) fail(`git submodule status failed in ${ws}: ${(status.stderr || '').trim()}`);
  const missing = (status.stdout || '').split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1).trim().split(/\s+/)[1]).filter(Boolean);
  if (!missing.length) return;
  // A gitlink that is "missing" because its folder holds local files is an
  // adoption, not something to clone over: cloning fails and the user gets a
  // raw git error. Explain the way forward instead and leave the folder alone.
  const pendingAdoption = missing.filter((rel) => {
    const dir = path.join(ws, rel);
    try { return fs.existsSync(dir) && fs.readdirSync(dir).length > 0; } catch { return false; }
  });
  for (const rel of pendingAdoption) warn(notClonedMessage(path.basename(rel), rel));
  const toInit = missing.filter((rel) => !pendingAdoption.includes(rel));
  if (!toInit.length) return;
  say(`initialising ${toInit.length} submodule${toInit.length === 1 ? '' : 's'}: ${label}`);
  const update = spawnSync('git', ['-C', ws, 'submodule', 'update', '--init', '--', ...toInit], { encoding: 'utf8' });
  if (update.status !== 0) fail(`git submodule update failed in ${ws}: ${(update.stderr || '').trim().slice(-500)}`);
}

/** Why a non-empty folder that should be a clone is not one, and how to continue. */
const notClonedMessage = (key, rel) =>
  `${rel}/ has local files but is not a clone of the declared ${key} repository; ` +
  'run gojo sync --update-lock to adopt them (copied into the clone, never overwritten), or move the folder aside';

function normalizeRepo(item) { return typeof item === 'string' ? { path: item } : item; }

function repositoryDestinationMissing(dest) {
  if (!fs.existsSync(dest)) return true;
  // An uninitialized gitlink is an empty placeholder directory, not a clone.
  return fs.statSync(dest).isDirectory() && fs.readdirSync(dest).filter((name) => name !== '.DS_Store').length === 0;
}

function reconcileRepository(ws, item, locked = null, key = null) {
  const repo = normalizeRepo(item);
  const dest = safeDomainPath(ws, repo.path, 'repository path');
  if (repositoryDestinationMissing(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!repo.repo) { fs.mkdirSync(dest, { recursive: true }); note(`created ${repo.path}`); return; }
    assertGitSource(repo.repo, `repository ${repo.path}`);
    if (locked?.commit) assertCommit(locked.commit, `domain.lock.json repositories.${repo.path}`);
    say(`cloning ${repo.path}${locked?.commit ? ` at ${locked.commit.slice(0, 12)}` : ''}`);
    const args = ['clone'];
    if (locked?.commit) args.push('--no-checkout');
    if (repo.ref) args.push('--branch', repo.ref);
    args.push('--', repo.repo, dest);
    const r = spawnSync('git', args, { encoding: 'utf8' });
    if (r.status !== 0) fail(`could not clone ${key ? `${key} ` : ''}${maskGitUrl(repo.repo)}: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
    if (locked?.commit) {
      const checkout = spawnSync('git', ['-C', dest, 'checkout', '--detach', locked.commit], { encoding: 'utf8' });
      if (checkout.status !== 0) fail(`locked commit ${locked.commit} is unavailable in ${repo.path}: ${(checkout.stderr || '').trim().slice(-400)}`);
    }
    return;
  }
  if (repo.repo && !fs.existsSync(path.join(dest, '.git'))) fail(key ? notClonedMessage(key, repo.path) : `${dest} exists but is not a Git repository`);
}

const sharedUntrackedText = (key, rel) => (key === 'tasks'
  ? `repo tasks are not tracked by Git: ${rel}/ is local to this machine and may be lost; ` +
    'declare tasks.repo in domain.json (gojo task repo set <git-url>) to share them'
  : `artifacts are not tracked by Git: ${rel}/ is local to this machine and may be lost; ` +
    'declare artifacts.repo in domain.json (gojo artifacts set <git-url>) to share them');
const artifactsUntrackedText = (rel) => sharedUntrackedText('artifacts', rel);

function gitText(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
}

/** True when `ws` is itself the top level of a Git repository (not merely inside one). */
function workspaceIsGitRoot(ws) {
  const top = gitText(ws, ['rev-parse', '--show-toplevel']);
  return top !== null && realpathLoose(top) === realpathLoose(ws);
}

/** Keep the gojo-owned recovery marker out of Git without editing .gitignore. */
function ensureIncompleteSetupExclude(ws) {
  const gitDir = path.join(ws, '.git');
  try {
    if (!fs.lstatSync(gitDir).isDirectory()) return;
    const info = path.join(gitDir, 'info');
    fs.mkdirSync(info, { recursive: true });
    const file = path.join(info, 'exclude');
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.split(/\r?\n/).includes(INCOMPLETE_SETUP_IGNORE)) return;
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${INCOMPLETE_SETUP_IGNORE}\n`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** Create a missing workspace repository; new/resume also selects its branches. */
function ensureWorkspaceGit(ws, domain, { username = null, selectBranch = false } = {}) {
  const missing = !workspaceIsGitRoot(ws);
  if (missing) {
    fs.mkdirSync(ws, { recursive: true });
    const result = spawnSync('git', ['-C', ws, 'init'], { encoding: 'utf8' });
    if (result.status !== 0) fail(`could not initialize workspace Git repository: ${(result.stderr || result.stdout || '').trim()}`);
    note('initialized workspace Git repository');
  }
  ensureIncompleteSetupExclude(ws);
  if (domain?.teamName && (missing || selectBranch)) {
    return selectWorkspaceBranch(ws, domain, { username: username || undefined });
  }
  return { ...inspectBranches(ws, domain, username ? { username } : {}), target: null, changed: false };
}

/**
 * Register clones as Git submodules of the workspace repository: `.gitmodules`
 * plus a gitlink per path, committed locally in ONE commit that contains only
 * those paths (anything else the user staged stays staged). Without it a plain
 * `git add` offers to record the directory as an embedded repository.
 *
 * `entries` are { path, repo, branch? }. A path that already has a gitlink is
 * skipped (so this is idempotent); a path tracked as normal files is refused.
 * Returns the registered paths. It never pushes, never rewrites .gitmodules
 * sections it does not own, and does nothing outside a Git repository.
 */
function registerWorkspaceSubmodules(ws, entries, { message }) {
  if (!entries.length || !workspaceIsGitRoot(ws)) return [];
  const registered = [];
  for (const entry of entries) {
    const rel = String(entry.path).replace(/^\/+|\/+$/g, ''); // relative to the workspace root
    if (!rel) continue;
    if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) continue;
    if (gitText(ws, ['ls-files', '--', rel])) {
      warn(`${rel} is tracked as normal files in the workspace repository; refusing to turn it into a submodule`);
      continue;
    }
    const args = ['submodule', 'add', '--force', ...(entry.branch ? ['--branch', entry.branch] : []), '--', entry.repo, rel];
    const r = spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
    if (r.status !== 0) { warn(`could not register ${rel} as a submodule: ${maskTextUrls((r.stderr || '').trim().slice(-300))}`); continue; }
    registered.push({ rel, branch: entry.branch || null });
  }
  if (!registered.length) return [];
  const rels = registered.map((r) => r.rel);
  const commit = spawnSync('git', ['-C', ws, 'commit', '--no-verify', '-q', '-m', message(rels), '--', '.gitmodules', ...rels], { encoding: 'utf8' });
  if (commit.status !== 0) {
    warn(`${rels.join(', ')} ${rels.length === 1 ? 'is' : 'are'} staged as submodules but not committed; commit .gitmodules and ${rels.length === 1 ? 'it' : 'them'} before publishing`);
    return rels;
  }
  for (const r of registered) note(`${r.rel}: registered as a submodule${r.branch ? ` on ${r.branch}` : ''}`);
  return rels;
}

const submoduleCommitMessage = (rels) =>
  `gojo: register ${rels.length} ${rels.length === 1 ? 'repository as a submodule' : 'repositories as submodules'}`;

/** Declared repositories (those with a URL) that are cloned and not yet a gitlink in the workspace. */
function registerDeclaredRepositories(ws, domain) {
  if (domain.repositories.submodules === false) return [];
  const pending = declaredRepositories(domain).filter((repo) => {
    const rel = String(repo.path).replace(/^\/+|\/+$/g, '');
    const dest = safeDomainPath(ws, repo.path, 'repository path');
    return fs.existsSync(path.join(dest, '.git')) && !(workspaceIsGitRoot(ws) && (gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 '));
  });
  if (!pending.length) return [];
  // Not a Git repository yet (a fresh `gojo new` workspace): nothing to register; a later sync does it.
  if (!workspaceIsGitRoot(ws)) return [];
  return registerWorkspaceSubmodules(ws, pending.map((repo) => ({ path: repo.path, repo: repo.repo, branch: repo.ref || null })), { message: submoduleCommitMessage });
}

function registerSharedSubmodule(ws, domain, key) {
  const artifacts = domain[key];
  if (!artifacts?.repo) return;
  const rel = artifacts.path.replace(/^\/+|\/+$/g, '');
  if (!rel) return;
  if (gitText(ws, ['rev-parse', '--git-dir']) === null) return; // no workspace repository yet; publish initialises it
  if ((gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')) return;
  if (gitText(ws, ['ls-files', '--', rel])) {
    warn(`${rel} is tracked as normal files in the workspace repository; refusing to turn it into a submodule`);
    return;
  }
  const branch = artifacts.ref || artifactsBranch(path.resolve(ws, rel), null);
  const r = spawnSync('git', ['-C', ws, 'submodule', 'add', '--force', ...(branch ? ['--branch', branch] : []), '--', artifacts.repo, rel], { encoding: 'utf8' });
  if (r.status !== 0) { warn(`could not register ${rel} as a submodule: ${maskTextUrls((r.stderr || '').trim().slice(-300))}`); return; }
  if (key === 'tasks' && branch) {
    // The clone may sit on the user branch; the recorded gitlink is the shared branch tip.
    const tip = gitText(path.resolve(ws, rel), ['rev-parse', '--verify', `refs/heads/${branch}`]);
    if (tip) spawnSync('git', ['-C', ws, 'update-index', '--cacheinfo', `160000,${tip},${rel}`], { encoding: 'utf8' });
  }
  const message = `gojo: register ${rel} as the ${key} submodule`;
  const commit = spawnSync('git', ['-C', ws, 'commit', '--no-verify', '-q', '-m', message, '--', '.gitmodules', rel], { encoding: 'utf8' });
  if (commit.status !== 0) {
    warn(`${rel} submodule is staged but not committed; commit .gitmodules and ${rel} before publishing`);
    return;
  }
  note(`${rel}: registered as a submodule${branch ? ` on ${branch}` : ''}`);
}

/** The branch an artifacts clone should be on: the declared ref, else origin's default. */
function artifactsBranch(dest, declared) {
  if (declared) return declared;
  const head = gitText(dest, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  return head ? head.replace(/^origin\//, '') : null;
}

/**
 * Artifacts are HTML and Markdown outputs shared through their own repository,
 * mounted as a submodule of the workspace. They are cloned on a branch (never
 * a detached lock commit) and stay out of domain.lock.json: they change too
 * often to pin, and gojo publish records the current commit as the gitlink.
 */
function reconcileSharedFolder(ws, domain, key, options = {}) {
  reconcileSharedFolderCore(ws, domain, key, options);
  if (key === 'tasks' && domain.tasks.repo) ensureTasksUserBranch(ws, domain);
}

const slashTrim = (p) => String(p).replace(/^\/+|\/+$/g, '');

/** Gitlinks under repositories.root that no declaration claims any more (needs a Git workspace). */
function undeclaredRepositoryGitlinks(ws, domain) {
  if (!workspaceIsGitRoot(ws)) return [];
  const declared = [
    ...repositoryEntries(domain).map((item) => normalizeRepo(item).path),
    ...SHARED_FOLDERS.map((key) => domain[key].path),
  ];
  return undeclaredGitlinks(gitText(ws, ['ls-files', '--stage']) || '', domain.repositories.root || 'repos', declared);
}

/**
 * Commit only the given path changes on top of HEAD, without touching the index or anything
 * else the user staged. `git commit -- <path>` cannot do this for a removed gitlink: it would
 * re-add the clone that is still on disk. Built with plumbing in a temporary index.
 * `remove` paths are deleted from the tree; `files` take their working-tree content (or are
 * deleted when absent). Returns false when it could not commit (no HEAD, no identity, ...).
 */
function commitPathsFromHead(ws, message, { remove = [], files = [] }) {
  const head = gitText(ws, ['rev-parse', '--verify', '-q', 'HEAD']);
  const gitDir = gitText(ws, ['rev-parse', '--absolute-git-dir']);
  if (!head || !gitDir) return false;
  const index = path.join(gitDir, `gojo-index-${process.pid}`);
  const git = (args) => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index } });
  try {
    if (git(['read-tree', 'HEAD']).status !== 0) return false;
    for (const rel of remove) if (git(['update-index', '--force-remove', '--', rel]).status !== 0) return false;
    for (const rel of files) {
      if (!fs.existsSync(path.join(ws, rel))) { git(['update-index', '--force-remove', '--', rel]); continue; }
      const blob = git(['hash-object', '-w', '--', rel]);
      if (blob.status !== 0 || git(['update-index', '--add', '--cacheinfo', `100644,${blob.stdout.trim()},${rel}`]).status !== 0) return false;
    }
    const tree = git(['write-tree']);
    if (tree.status !== 0) return false;
    if (tree.stdout.trim() === gitText(ws, ['rev-parse', 'HEAD^{tree}'])) return true;
    const commit = git(['commit-tree', tree.stdout.trim(), '-p', head, '-m', message]);
    if (commit.status !== 0) return false;
    return git(['update-ref', '-m', `commit: ${message}`, 'HEAD', commit.stdout.trim(), head]).status === 0;
  } finally { fs.rmSync(index, { force: true }); }
}

/**
 * Drop the gitlink and .gitmodules section of repositories that are no longer
 * declared, in ONE path-limited local commit. The clone on disk is never touched.
 */
function unregisterUndeclaredRepositories(ws, domain, lockedPaths = new Set()) {
  if (domain.repositories.submodules === false) return [];
  // Only what gojo registered: a path that was locked before and is not declared now.
  // Hand-added submodules are left alone (doctor warns about them).
  const gone = undeclaredRepositoryGitlinks(ws, domain).filter((rel) => lockedPaths.has(rel));
  if (!gone.length) return [];
  const removed = [];
  for (const rel of gone) {
    const r = spawnSync('git', ['-C', ws, 'rm', '--cached', '-q', '--', rel], { encoding: 'utf8' });
    if (r.status !== 0) { warn(`could not unregister ${rel}: ${(r.stderr || '').trim().slice(-200)}`); continue; }
    removed.push(rel);
  }
  if (!removed.length) return [];
  const modules = path.join(ws, '.gitmodules');
  let touchedModules = false;
  const absorbed = [];
  if (fs.existsSync(modules)) {
    const names = gitmodulesNamesForPaths(fs.readFileSync(modules, 'utf8'), removed);
    for (const name of names) {
      const dir = path.join(ws, '.git', 'modules', name);
      if (fs.existsSync(dir)) absorbed.push({ name, dir });
    }
    for (const name of names) {
      spawnSync('git', ['-C', ws, 'config', '-f', '.gitmodules', '--remove-section', `submodule.${name}`], { encoding: 'utf8' });
      spawnSync('git', ['-C', ws, 'config', '--remove-section', `submodule.${name}`], { encoding: 'utf8' }); // .git/config may not have it
      touchedModules = true;
    }
    if (touchedModules) {
      if (/^\[submodule /m.test(fs.readFileSync(modules, 'utf8'))) spawnSync('git', ['-C', ws, 'add', '--', '.gitmodules'], { encoding: 'utf8' });
      else {
        spawnSync('git', ['-C', ws, 'rm', '-q', '--cached', '--', '.gitmodules'], { encoding: 'utf8' });
        fs.rmSync(modules, { force: true });
      }
    }
  }
  const message = `gojo: unregister ${removed.length} ${removed.length === 1 ? 'repository' : 'repositories'}`;
  if (!commitPathsFromHead(ws, message, { remove: removed, files: touchedModules ? ['.gitmodules'] : [] })) warn(`${removed.join(', ')} ${removed.length === 1 ? 'is' : 'are'} unregistered in the index but not committed; commit the removal before publishing`);
  for (const rel of removed) note(`${rel}: unregistered (clone left on disk; git status will list it as untracked until you delete it)`);
  for (const { dir } of absorbed) note(`git data: ${dir} still holds the clone's history; deleting only the clone directory leaves it, deleting it loses unpushed commits`);
  return removed;
}

/**
 * The tasks clone works on the user's own branch (named after the username);
 * the repository's default branch is the team branch that gojo task land
 * merges into. Never switches a dirty clone.
 */
function ensureTasksUserBranch(ws, domain) {
  switchTasksUserBranch(safeDomainPath(ws, domain.tasks.path, 'tasks.path'), domain);
}

function switchTasksUserBranch(dest, domain) {
  if (!fs.existsSync(path.join(dest, '.git'))) return;
  let username;
  try { username = workspaceIdentity(domain, { username: settingsUsername() }).username; }
  catch (e) { warn(`tasks: cannot derive the user branch (${e.message})`); return; }
  const current = gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD']);
  if (current === username) return;
  if (repositoryDirty(dest)) { warn(`${domain.tasks.path} has uncommitted changes; staying on ${current || 'a detached HEAD'} instead of ${username}`); return; }
  const base = artifactsBranch(dest, domain.tasks.ref);
  let sw = spawnSync('git', ['-C', dest, 'switch', '-q', username], { encoding: 'utf8' });
  if (sw.status !== 0) sw = spawnSync('git', ['-C', dest, 'switch', '-q', '-c', username, ...(base ? [base] : [])], { encoding: 'utf8' });
  if (sw.status !== 0) { warn(`${domain.tasks.path}: could not switch to ${username}: ${(sw.stderr || '').trim().slice(-200)}`); return; }
  note(`${domain.tasks.path}: working on branch ${username}`);
}


// ── adopting local folders ──────────────────────────────────────────────────
// artifacts/, tasks/ and the wiki start life as local folders. When a repository
// is declared for one that already has files, sync clones the repository beside
// it, copies the local files in as uncommitted changes and swaps the two. Files
// already on the remote win; clashes are kept as <name>.local. See src/adopt.mjs.

const adoptionRecovery = (rel, key) =>
  `Nothing was changed. Fix access, or move ${rel}/ aside and run gojo sync, then copy the files back; ` +
  `gojo ${key === 'tasks' ? 'task repo' : key} unset reverts the declaration`;

/** The line of Git's stderr that says why it failed (the `fatal:` line, else the first). */
function gitFailureReason(stderr, fallback = 'git failed') {
  const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/.test(l)) || lines[0] || fallback;
  return maskTextUrls(line.replace(/^(fatal|error):\s*/, ''));
}

function adoptableFolder(ws, domain, key) {
  const entry = domain[key];
  if (!entry?.repo) return null;
  const dest = safeDomainPath(ws, entry.path, `${key}.path`);
  if (isSymlinkedFolder(dest)) {
    fail(`cannot adopt ${entry.path}/: it is a symlink to a folder with files, and replacing the link would relocate your data. Point ${key}.path at the real folder, or remove the link`);
  }
  return isAdoptableFolder(dest) ? { entry, dest } : null;
}

/** True when the workspace repository tracks the folder's files as normal files (submodule mode only). */
function trackedInWorkspace(ws, domain, rel) {
  if (domain.repositories.submodules === false || !workspaceIsGitRoot(ws)) return false;
  return Boolean(gitText(ws, ['ls-files', '--', rel.replace(/^\/+|\/+$/g, '')]));
}

/** Keep an adoption sibling out of `git status` with an exact line in the local-only .git/info/exclude. */
function excludeLocally(ws, absolute, add = true) {
  try {
    const gitDir = path.join(ws, '.git');
    if (!fs.lstatSync(gitDir).isDirectory()) return;
    const rel = path.relative(path.resolve(ws), path.resolve(absolute)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return;
    const file = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (add) ensureIgnoreRules(file, [`/${rel}/`]);
    else removeIgnoreRules(file, [`/${rel}/`]);
  } catch { /* no workspace repository, or an unwritable exclude file */ }
}

function adoptLocalFolders(ws, domain, locks = null) {
  const found = ['wiki', ...SHARED_FOLDERS].map((key) => ({ key, ...adoptableFolder(ws, domain, key) })).filter((item) => item.entry);
  // Check every folder before the first write: a refusal leaves everything untouched.
  for (const { key, entry, dest } of found) {
    assertGitSource(entry.repo, key);
    preflightLocalFolder(dest, entry.path);
    if (trackedInWorkspace(ws, domain, entry.path) && gitText(ws, ['status', '--porcelain', '--', entry.path])) {
      fail(`cannot adopt ${entry.path}/: it has uncommitted changes in the workspace repository. Commit or stash them first, then run gojo sync`);
    }
  }
  for (const item of found) adoptFolder(ws, domain, item, locks);
  return new Set(found.map((item) => item.entry.path));
}

function adoptFolder(ws, domain, { key, entry, dest }, locks) {
  const rel = entry.path;
  const tracked = trackedInWorkspace(ws, domain, rel);
  const tmp = siblingPath(dest, 'adopt');
  // The wiki is locked: when a lock entry exists the clone must be at that commit, like any locked repository.
  const lockedCommit = key === 'wiki' ? locks?.[rel]?.commit : null;
  if (lockedCommit) assertCommit(lockedCommit, `domain.lock.json repositories.${rel}`);
  say(`adopting ${rel}/ into a clone of ${maskGitUrl(entry.repo)}${lockedCommit ? ` at ${lockedCommit.slice(0, 12)}` : ''}`);
  excludeLocally(ws, tmp);
  const args = ['clone'];
  if (lockedCommit) args.push('--no-checkout');
  if (entry.ref) args.push('--branch', entry.ref);
  args.push('--', entry.repo, tmp);
  const abandon = () => { removeQuietly(tmp); excludeLocally(ws, tmp, false); };
  const clone = spawnSync('git', args, { encoding: 'utf8' });
  if (clone.status !== 0) {
    abandon();
    fail(`could not adopt ${rel}/: cannot clone ${maskGitUrl(entry.repo)} (${gitFailureReason(clone.stderr, 'git clone failed')}). ${adoptionRecovery(rel, key)}`);
  }
  if (lockedCommit) {
    const checkout = spawnSync('git', ['-C', tmp, 'checkout', '--detach', lockedCommit], { encoding: 'utf8' });
    if (checkout.status !== 0) {
      abandon();
      fail(`could not adopt ${rel}/: locked commit ${lockedCommit} is unavailable (${gitFailureReason(checkout.stderr)}). ${adoptionRecovery(rel, key)}`);
    }
  }
  if (gitText(tmp, ['rev-parse', '--verify', 'HEAD']) === null) {
    abandon();
    fail(`could not adopt ${rel}/: ${maskGitUrl(entry.repo)} has no commits; push an initial commit first. ${adoptionRecovery(rel, key)}`);
  }
  let copied;
  let ignored = [];
  let swapped;
  try {
    // Tasks live on the user's branch, so the adopted files land there.
    if (key === 'tasks') switchTasksUserBranch(tmp, domain);
    copied = copyLocalInto(dest, tmp);
    const adoptedFiles = copied.mapping.filter((m) => m.kind === 'file' || m.kind === 'symlink')
      .map((m) => path.relative(tmp, m.to).split(path.sep).join('/'));
    if (adoptedFiles.length) {
      const check = spawnSync('git', ['-C', tmp, 'check-ignore', '-z', '--stdin'], { encoding: 'utf8', input: `${adoptedFiles.join('\0')}\0` });
      if (check.status === 0) ignored = (check.stdout || '').split('\0').filter(Boolean);
    }
    swapped = swapIn(dest, tmp);
  } catch (e) {
    abandon();
    throw e;
  }
  excludeLocally(ws, tmp, false);
  excludeLocally(ws, swapped.prev);
  if (tracked) {
    const rm = spawnSync('git', ['-C', ws, 'rm', '-r', '--cached', '-q', '--', rel.replace(/^\/+|\/+$/g, '')], { encoding: 'utf8' });
    if (rm.status !== 0) warn(`${rel}: could not drop the tracked files from the workspace index: ${(rm.stderr || '').trim().slice(-200)}`);
  }
  say(`adopted ${rel}/: ${copied.copied - copied.kept} file(s) moved into the clone as uncommitted changes, ${copied.collisions.length} kept as .local`);
  for (const c of copied.collisions) note(`${rel}/${c.rel} -> ${rel}/${c.to} (the remote already has a different ${c.rel})`);
  if (ignored.length) note(`${ignored.length} adopted file(s) are ignored by the repository's .gitignore and will not be committed (e.g. ${rel}/${ignored[0]})`);
  note(`your original folder is kept at ${swapped.prev}; once you have checked the clone, remove it with: rm -rf '${swapped.prev}'`);
  note(key === 'tasks'
    ? 'next: gojo task save, then gojo task land'
    : key === 'wiki'
      ? `next: commit and push from ${rel}/ (or a worktree), then gojo sync --update-lock`
      : `next: commit and push from ${rel}/ (or from a worktree: gojo worktree create ${key} <task>)`);
}

function reconcileSharedFolderCore(ws, domain, key, { deferSubmoduleRegistration = false } = {}) {
  const artifacts = domain[key];
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  if (!artifacts.repo) {
    fs.mkdirSync(dest, { recursive: true });
    warn(sharedUntrackedText(key, artifacts.path));
    return;
  }
  assertGitSource(artifacts.repo, key);
  if (repositoryDestinationMissing(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    say(`cloning ${key} ${artifacts.path}`);
    const args = ['clone'];
    if (artifacts.ref) args.push('--branch', artifacts.ref);
    args.push('--', artifacts.repo, dest);
    const r = spawnSync('git', args, { encoding: 'utf8' });
    if (r.status !== 0) fail(`could not clone ${key} ${maskGitUrl(artifacts.repo)}: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
    if (!deferSubmoduleRegistration) registerSharedSubmodule(ws, domain, key);
    return;
  }
  if (!fs.existsSync(path.join(dest, '.git'))) {
    fail(notClonedMessage(key, artifacts.path));
  }
  const origin = repositoryOriginProblem(ws, artifacts, dest);
  if (origin && !origin.missing) warn(`${artifacts.path}: ${origin.text}; the remote was not changed`);
  else if (!origin && !deferSubmoduleRegistration) registerSharedSubmodule(ws, domain, key);
  if (gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD'])) return;
  // A recursive submodule update leaves the checkout detached at the gitlink;
  // commits made there would be lost, so move a clean checkout onto its branch.
  const branch = artifactsBranch(dest, artifacts.ref);
  if (branch && !repositoryDirty(dest)) {
    const sw = spawnSync('git', ['-C', dest, 'switch', branch], { encoding: 'utf8' });
    if (sw.status === 0) { note(`${artifacts.path}: switched from a detached HEAD to ${branch}`); return; }
  }
  warn(`${artifacts.path} is on a detached HEAD; check out a branch before committing ${key}`);
}

/** Wiki files that are not Markdown (.order and dotfiles are allowed). */
function wikiNonMarkdownFiles(ws, domain) {
  const dir = safeDomainPath(ws, domain.wiki.path, 'wiki.path');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  let rels = null;
  if (gitText(dir, ['rev-parse', '--show-toplevel']) !== null) {
    const r = spawnSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'], { encoding: 'utf8' });
    if (r.status === 0) rels = (r.stdout || '').split('\0').filter(Boolean);
  }
  if (!rels) {
    rels = [];
    const walk = (abs, rel) => {
      for (const name of fs.readdirSync(abs)) {
        if (name === '.git') continue;
        const childAbs = path.join(abs, name);
        const childRel = rel ? `${rel}/${name}` : name;
        if (fs.lstatSync(childAbs).isDirectory()) walk(childAbs, childRel);
        else rels.push(childRel);
      }
    };
    walk(dir, '');
  }
  const allowed = (rel) => {
    const base = rel.split('/').pop();
    return /\.md$/i.test(base) || base === '.order' || base.startsWith('.');
  };
  return rels.filter((rel) => !allowed(rel)).sort();
}

function fileTreeHash(target) {
  const h = crypto.createHash('sha256');
  function walk(p, rel = '') {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name), `${rel}/${name}`);
    } else if (st.isFile()) { h.update(`F${rel}\0`); h.update(fs.readFileSync(p)); }
  }
  walk(target);
  return h.digest('hex');
}

/** Component-wise path order, matching fileTreeHash's depth-first sorted walk. */
function comparePathSegments(a, b) {
  const aa = a.split('/');
  const bb = b.split('/');
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    if (aa[i] < bb[i]) return -1;
    if (aa[i] > bb[i]) return 1;
  }
  return aa.length - bb.length;
}

/**
 * Hash of what a fresh clone of this workspace would contain, for lock hashes
 * only. Inside a Git work tree that is exactly Git's view - tracked files plus
 * untracked, non-ignored files (git ls-files --cached --others
 * --exclude-standard) - so machine-local, git-ignored files (__pycache__,
 * .claude, domain.local.json) never enter the lock and a clean clone can
 * reproduce it. Outside Git the tree is walked with the same machine-local
 * skips. Byte format and ordering match fileTreeHash, so locks of clean trees
 * stay valid; fileTreeHash itself must keep hashing every file, because it
 * compares a source tree against a git-ignored destination during sync.
 */
function lockTreeHash(target) {
  const h = crypto.createHash('sha256');
  const apply = (rel, p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L/${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isFile()) { h.update(`F/${rel}\0`); h.update(fs.readFileSync(p)); }
  };
  if (fs.existsSync(target)) {
    const top = spawnSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status === 0) {
      const listed = spawnSync('git', ['-C', target, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
      if (listed.status === 0) {
        const rels = listed.stdout.split('\0').filter(Boolean).sort(comparePathSegments);
        for (const rel of rels) {
          try { apply(rel, path.join(target, rel)); }
          catch (e) { if (e.code !== 'ENOENT') throw e; } // staged but deleted: not in a clone
        }
        return h.digest('hex');
      }
    }
  }
  const skipDirs = new Set(['.git', '__pycache__']);
  function walk(p, rel = '') {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { h.update(`L${rel}\0${fs.readlinkSync(p)}\0`); return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) {
        if (skipDirs.has(name)) continue;
        walk(path.join(p, name), `${rel}/${name}`);
      }
    } else if (st.isFile() && !p.endsWith('.pyc') && !p.endsWith('.DS_Store')) {
      h.update(`F${rel}\0`); h.update(fs.readFileSync(p));
    }
  }
  walk(target);
  return h.digest('hex');
}

/** A fresh, unique directory name under the state backups dir. */
function backupDestination(label) {
  const safe = String(label).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'backup';
  const dir = path.join(stateDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`);
}

/**
 * Replace `dest` (strictly inside `root`) with a copy of `source`, backing up a
 * differing existing copy first. Refuses symlinked components between `root`
 * and `dest`, so a tracked `.claude -> ~/.claude` cannot redirect the removal
 * or the copy. Returns true when something changed.
 */
function replaceTree(root, source, dest, label) {
  assertNoSymlinkBelow(root, dest, label);
  const exists = fs.existsSync(dest);
  if (exists && fileTreeHash(source) === fileTreeHash(dest)) return false;
  if (exists) {
    const backup = backupDestination(label);
    fs.cpSync(dest, backup, { recursive: true, verbatimSymlinks: true });
    note(`backup: ${backup}`);
    fs.rmSync(dest, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  assertNoSymlinkBelow(root, dest, label); // re-check after creating parents
  fs.cpSync(source, dest, { recursive: true, verbatimSymlinks: true });
  return true;
}

function materializeOne(ws, source, dest, label) {
  if (replaceTree(ws, source, dest, label)) note(`materialized ${label}`);
}

/** Read-only path/symlink validation kept ahead of the trust gate. */
function preflightDomainAssetTargets(ws, domain) {
  for (const item of domain.skills || []) {
    if (item.source !== 'local') continue;
    const targetKind = item.target || 'skills';
    if (!['skills', 'hooks', 'claude'].includes(targetKind)) fail(`unsupported local asset target '${targetKind}'`);
    const source = safeDomainPath(ws, item.path, `skills path ${item.path}`);
    if (!fs.existsSync(source)) continue;
    const destRoot = targetKind === 'claude' ? path.join(ws, '.claude') : path.join(ws, '.claude', targetKind);
    assertNoSymlinkBelow(ws, destRoot, `${targetKind} target`);
    for (const name of fs.readdirSync(source)) {
      if (name !== '.DS_Store') assertNoSymlinkBelow(ws, path.join(destRoot, name), `${targetKind}-${name}`);
    }
  }
}

function materializeDomainAssets(ws, domain) {
  if ((domain.skills || []).some((item) => item.source === 'local' && ['hooks', 'claude'].includes(item.target))) {
    assertWorkspaceStillTrusted(ws);
  }
  for (const item of domain.skills || []) {
    if (item.source !== 'local') continue;
    const targetKind = item.target || 'skills';
    if (!['skills', 'hooks', 'claude'].includes(targetKind)) fail(`unsupported local asset target '${targetKind}'`);
    const source = safeDomainPath(ws, item.path, `skills path ${item.path}`);
    if (!fs.existsSync(source)) continue;
    const destRoot = targetKind === 'claude' ? path.join(ws, '.claude') : path.join(ws, '.claude', targetKind);
    // `.claude` (and `.claude/<kind>`) must be real directories of this workspace.
    assertNoSymlinkBelow(ws, destRoot, `${targetKind} target`);
    fs.mkdirSync(destRoot, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      if (name === '.DS_Store') continue;
      materializeOne(ws, path.join(source, name), path.join(destRoot, name), `${targetKind}-${name}`);
    }
  }
}

/** Where a task's local notes live (the directory exists once the worktree was created). */
function ensureActiveContextPath(ws, policy, group, repo, taskDir) {
  return path.resolve(resolveContextRoot(ws, policy.contextRoot), group, repo, taskDir);
}

function worktreeParts(group, repo, task) {
  for (const [label, value] of [['group', group], ['repository', repo]]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value || '')) fail(`${label} must be one safe path segment`);
  }
  if (!task || task.startsWith('/') || task.includes('\\') || task.split('/').some((p) => !p || p === '.' || p === '..')) {
    fail('task must be a safe relative branch/path name');
  }
}

function worktreeDestination(ws, domain, group, repo, task, taskDir = task) {
  worktreeParts(group, repo, task);
  const layout = domain.worktrees.layout || '{group}/{repo}/{task}';
  for (const token of ['{group}', '{repo}', '{task}']) if (!layout.includes(token)) fail(`worktrees.layout must contain ${token}`);
  const relative = layout.replaceAll('{group}', group).replaceAll('{repo}', repo).replaceAll('{task}', taskDir);
  const root = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  const dest = path.resolve(root, relative);
  if (dest !== root && !dest.startsWith(`${root}${path.sep}`)) fail('worktrees.layout escapes worktrees.root');
  return dest;
}

/**
 * The wiki and artifacts repositories are top-level (not under repositories.root).
 * They are worktree-capable like any declared repository: the group is the
 * setting name ('artifacts' or 'wiki') and the repo is the folder name, so
 * gojo worktree create artifacts <task> works. Only configured repositories count.
 */
function topLevelRepos(ws, domain) {
  const found = new Map();
  for (const group of ['wiki', ...SHARED_FOLDERS]) {
    const section = domain[group];
    if (!section?.repo || typeof section.path !== 'string') continue;
    const repo = path.basename(section.path.replace(/\/+$/, ''));
    if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo === '.' || repo === '..') continue;
    found.set(`${group}/${repo}`, { group, repo, source: safeDomainPath(ws, section.path, `${group}.path`) });
  }
  return found;
}

function worktreeSource(ws, domain, group, repo) {
  worktreeParts(group, repo, 'task');
  const top = topLevelRepos(ws, domain).get(`${group}/${repo}`);
  if (top) return top.source;
  return safeDomainPath(ws, `${domain.repositories.root}/${group}/${repo}`, 'worktree source');
}

// Herdr only opens declared repositories; it neither clones nor creates Git worktrees.
function herdrRepoDeclarations(ws, domain) {
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  const repos = new Map();
  for (const item of repositoryEntries(domain)) {
    const source = safeDomainPath(ws, normalizeRepo(item).path, 'repository path');
    const parts = path.relative(root, source).split(path.sep);
    if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== '..' && p !== '.')) continue;
    const [group, repo] = parts;
    repos.set(`${group}/${repo}`, { group, repo, source });
  }
  for (const [key, top] of topLevelRepos(ws, domain)) repos.set(key, top);
  return repos;
}

function gitInspect(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : null;
}

function isMainCheckout(source) {
  if (!fs.existsSync(path.join(source, '.git'))) return false;
  const root = gitInspect(source, 'rev-parse', '--show-toplevel');
  const own = gitInspect(source, 'rev-parse', '--absolute-git-dir');
  const common = gitInspect(source, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return Boolean(root && own && common && fs.realpathSync(root) === fs.realpathSync(source)
    && fs.realpathSync(own) === fs.realpathSync(common));
}

function samePathReal(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
}

function herdrExistingTask(ws, domain, repo, task) {
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const destination = worktreeDestination(ws, domain, repo.group, repo.repo, task, taskDirectoryName(task, policy));
  const common = gitInspect(repo.source, 'rev-parse', '--absolute-git-dir');
  const taskRoot = gitInspect(destination, 'rev-parse', '--show-toplevel');
  const taskCommon = gitInspect(destination, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const taskGitDir = gitInspect(destination, 'rev-parse', '--absolute-git-dir');
  const branch = gitInspect(destination, 'symbolic-ref', '--quiet', 'HEAD');
  // The marker name hashes the path used at creation; a symlinked workspace path hashes differently, so fall back
  // to scanning this clone's markers for one whose recorded path is the same directory.
  let marker = common && readJson(markerPath(common, destination), null);
  if (common && !marker) {
    const dir = path.join(common, 'gojo-worktrees');
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : []) {
      const candidate = readJson(path.join(dir, name), null);
      if (candidate?.path && samePathReal(candidate.path, destination)) { marker = candidate; break; }
    }
  }
  const listed = gitInspect(repo.source, 'worktree', 'list', '--porcelain', '-z') || '';
  const registered = listed.split('\0\0').some((entry) => {
    const fields = entry.split('\0');
    if (!fields[0].startsWith('worktree ') || !fields.includes(`branch refs/heads/${task}`)) return false;
    const listedPath = fields[0].slice('worktree '.length);
    try { return fs.realpathSync(listedPath) === fs.realpathSync(destination); } catch { return false; }
  });
  if (!registered || !marker || marker.created_by !== 'gojo' || !samePathReal(marker.path, destination)
      || marker.branch !== task || branch !== `refs/heads/${task}` || !taskRoot || !taskCommon || !taskGitDir
      || fs.realpathSync(taskRoot) !== fs.realpathSync(destination)
      || fs.realpathSync(taskCommon) !== fs.realpathSync(common)
      || fs.realpathSync(taskGitDir) === fs.realpathSync(common)) {
    fail(`not an existing Gojo-owned task worktree: ${destination}`);
  }
  return { ...repo, task, destination };
}

// The native herdr adapter is loaded lazily so plain worktree commands never touch herdr.
async function herdrClient() {
  const { createHerdrClient } = await import('./src/herdr.mjs');
  const dir = path.join(stateDir(), 'herdr');
  return createHerdrClient({ lockDir: path.join(dir, 'locks'), stateFile: path.join(dir, 'mapping.json') });
}

async function herdrPreflight(client) {
  const status = await client.available();
  if (!status?.ok) fail(`herdr is not available: ${status?.reason || 'unknown reason'} (gojo never installs or starts herdr implicitly)`);
}

function herdrOwnedCwds(repo) {
  const listed = gitInspect(repo.source, 'worktree', 'list', '--porcelain', '-z') || '';
  const cwds = new Set([fs.realpathSync(repo.source)]);
  for (const field of listed.split('\0')) {
    if (field.startsWith('worktree ') && fs.existsSync(field.slice(9))) cwds.add(fs.realpathSync(field.slice(9)));
  }
  return [...cwds];
}

function herdrSpaceRequest(repo) {
  return { label: `${repo.group}/${repo.repo}`, cwd: fs.realpathSync(repo.source), ownedCwds: herdrOwnedCwds(repo) };
}

async function herdrOpenTask(client, repo, task, opts) {
  const space = herdrSpaceRequest(repo);
  return client.openTask({
    spaceLabel: space.label, spaceCwd: space.cwd, ownedCwds: space.ownedCwds,
    taskLabel: path.basename(task.destination), cwd: fs.realpathSync(task.destination),
  }, { focus: opts.focus !== false, recreate: Boolean(opts.recreate) });
}

function reportHerdr(results, opts) {
  if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  let attention = 0;
  for (const r of results) {
    for (const w of r.warnings || []) warn(`herdr ${r.target}: ${w}`);
    if (r.status === 'needs-attention' || r.status === 'error') attention++;
    if (opts.json) continue;
    const ids = [r.workspaceId, r.tabId].filter(Boolean).join(' ');
    note(`${r.status.padEnd(15)} ${r.target}${ids ? `  (${ids})` : ''}${r.reason ? `  - ${r.reason}` : ''}`);
  }
  if (attention) {
    warn(`${attention} herdr object(s) need attention; nothing was changed for them (rerun with --recreate to replace Gojo's record)`);
    process.exitCode = 1;
  }
}

function herdrDeclaredRepo(ws, domain, group, repo) {
  const found = herdrRepoDeclarations(ws, domain).get(`${group}/${repo}`);
  if (!found) fail(`${group}/${repo}: not a repository declared in domain.json`);
  if (!isMainCheckout(found.source)) fail(`${group}/${repo}: main checkout missing or not a Git main clone (${found.source}); run gojo sync`);
  return found;
}

async function cmdHerdr(opts) {
  const sub = opts.positionals[0];
  if (!sub || sub === 'install') return installHerdr();
  if (sub !== 'sync' && sub !== 'open') return fail(`unknown herdr subcommand: ${sub} (install|sync|open)`);
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  const client = await herdrClient();
  await herdrPreflight(client);
  const results = [];
  if (sub === 'sync') {
    if (opts.focus) fail('gojo herdr sync never focuses; use gojo herdr open <group> <repo> [task]');
    if (!opts.json) say(`herdr: one space per declared repository (${ws})`);
    for (const repo of herdrRepoDeclarations(ws, domain).values()) {
      const target = `${repo.group}/${repo.repo}`;
      if (!isMainCheckout(repo.source)) { results.push({ target, status: 'skipped', reason: 'not cloned (run gojo sync)' }); continue; }
      try {
        results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: false, recreate: Boolean(opts.recreate) })) });
      } catch (e) {
        results.push({ target, status: 'error', reason: e.message });
      }
    }
    return reportHerdr(results, opts);
  }
  const [, group, repoName, task] = opts.positionals;
  if (!group || !repoName) fail('usage: gojo herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]');
  const repo = herdrDeclaredRepo(ws, domain, group, repoName);
  if (task) {
    const owned = herdrExistingTask(ws, domain, repo, task);
    const target = `${group}/${repoName}:${path.basename(owned.destination)}`;
    try { results.push({ target, ...(await herdrOpenTask(client, repo, owned, opts)) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  } else {
    const target = `${group}/${repoName}`;
    try { results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: opts.focus !== false, recreate: Boolean(opts.recreate) })) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  }
  return reportHerdr(results, opts);
}

// Publish the workspace as a Git superproject (declared repos as submodule gitlinks). Dry run unless --apply/--push.
async function cmdPublish(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  const sp = await import('./src/superproject.mjs');
  const lock = readDomainLock(ws, false);
  const assetPaths = new Set(['.gojo/worktree-policy.json', '.gojo/mcp/catalog.json']);
  for (const asset of domainAssetLocks(ws, domain)) assetPaths.add(asset.path);
  const info = activeProfileInfo(ws);
  if (info.kind === 'workspace') assetPaths.add(path.relative(ws, activeProfileDir(ws)).split(path.sep).join('/'));
  else if (info.kind === 'home') warn('profile comes from this machine (home); consumers of the published workspace will not have it');
  // Workspace tasks are team state. User+workspace tasks belong to user
  // branches only, so they are staged only while a user branch is checked out.
  assetPaths.add('.gojo/tasks/workspace');
  const publishBranch = gitText(ws, ['branch', '--show-current']);
  if (publishBranch && domain.teamName && publishBranch !== domain.teamName) assetPaths.add('.gojo/tasks/mine');
  const declared = declaredRepositories(domain);
  for (const key of SHARED_FOLDERS) {
    const entry = domain[key];
    if (!entry.repo) continue;
    // Shared folders are published at the clone's current commit, never a lock
    // pin. The tasks clone sits on a user branch, so it pins the shared branch.
    const dest = safeDomainPath(ws, entry.path, `${key}.path`);
    const branch = entry.ref || (fs.existsSync(path.join(dest, '.git'))
      ? (key === 'tasks' ? artifactsBranch(dest, null) : gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD']))
      : null);
    declared.push({ path: entry.path, repo: entry.repo, ...(branch ? { ref: branch } : {}), pin: 'head', ...(key === 'tasks' ? { pinRef: branch } : {}) });
  }
  const plan = sp.planSuperproject({
    ws, declared, repositoriesRoot: domain.repositories.root, lock,
    assetPaths: [...assetPaths], submodulesMode: domain.repositories.submodules !== false,
    teamName: domain.teamName || null, branchTarget: opts.branch || null, origin: opts.origin || '',
    forceOrigin: Boolean(opts.forceOrigin), skipUncloned: Boolean(opts.skipUncloned),
    resolveRemote: Boolean(opts.resolveRemote), ignoreRules: domainIgnoreRules(domain, ws),
  });
  // Defense in depth: mask every URL that reaches stdout/stderr, even when
  // the planner already redacted its output.
  const writeJsonResult = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const safePlan = maskDeepUrls(plan);
  if (!opts.json) process.stdout.write(`${sp.formatPlan(safePlan)}\n`);
  for (const warning of safePlan.warnings) warn(warning);
  if (!safePlan.ok) {
    if (opts.json) writeJsonResult(safePlan);
    for (const problem of safePlan.blocking) process.stderr.write(`error: ${problem}\n`);
    process.exitCode = 1;
    return;
  }
  if (!opts.apply && !opts.push) {
    const trailer = 'dry run: nothing was changed. Add --apply to commit locally, --push to also push.';
    if (opts.json) {
      writeJsonResult(safePlan);
      process.stderr.write(`  ${trailer}\n`);
    } else note(trailer);
    return;
  }
  const mode = opts.push ? 'push' : 'apply';
  let report;
  try {
    report = sp.applySuperproject(ws, plan, { push: Boolean(opts.push) });
  } catch (err) {
    if (!opts.json) throw err;
    const failed = maskDeepUrls({
      committed: false, commit: null, ...err?.publishReport, mode, ok: false, pushed: false, error: err instanceof Error ? err.message : String(err),
    });
    writeJsonResult(failed);
    process.stderr.write(`error: ${failed.error}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.json) writeJsonResult(maskDeepUrls({ ...report, mode, ok: true }));
  else {
    say(report.commit ? `committed ${String(report.commit).slice(0, 12)} on ${report.branch}` : 'superproject already up to date');
    if (opts.push) note(report.pushed ? `pushed ${plan.targetBranch || report.branch} to origin` : 'not pushed');
  }
}

// The main-clone guard is an allowlist. The first word must be an allowed
// subcommand (so global options such as -c, -C, --git-dir, --exec-path can
// never precede it); some subcommands only allow specific sub-subcommands or
// exact forms; and options that write files or run programs are denied
// everywhere, including inside short-option clusters (-nO<pager>).
const GUARD_SUBCOMMANDS = {
  status: {}, diff: {}, log: {}, show: {}, 'rev-parse': {}, 'rev-list': {}, describe: {}, shortlog: {},
  'cat-file': {}, 'name-rev': {}, grep: {}, 'count-objects': {}, 'ls-files': {}, 'ls-tree': {},
  'for-each-ref': {}, 'show-ref': {}, 'merge-base': {}, blame: {}, annotate: {},
  reflog: { sub: ['show'], bare: true }, // expire/delete rewrite the reflog
  worktree: { sub: ['list'] },
  fetch: { exact: [['origin', '--prune']] },
};
const GUARD_DENIED_LONG = ['--output', '--output-directory', '--exec-path', '--exec', '--upload-pack', '--receive-pack',
  '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--open-files-in-pager', '--ext-diff',
  '--config'];
const GUARD_DENIED_SHORT = new Set(['o', 'O', 'c']);

function guardDenial(gitArgs) {
  const [sub, ...args] = gitArgs;
  const rule = Object.hasOwn(GUARD_SUBCOMMANDS, sub) ? GUARD_SUBCOMMANDS[sub] : null;
  if (!rule) return `'${sub}' is not a read-only subcommand`;
  if (rule.exact) {
    return rule.exact.some((form) => form.length === args.length && form.every((v, i) => v === args[i]))
      ? null : `only 'git ${sub} ${rule.exact.map((f) => f.join(' ')).join("' or '")}' is allowed`;
  }
  if (rule.sub) {
    if (!args.length) { if (!rule.bare) return `'git ${sub}' needs one of: ${rule.sub.join(', ')}`; }
    else if (!rule.sub.includes(args[0])) return `only 'git ${sub} ${rule.sub.join('|')}' is allowed`;
  }
  let pathspec = false;
  for (const arg of args) {
    if (pathspec) continue;
    if (arg === '--') { pathspec = true; continue; }
    if (arg.startsWith('--')) {
      // Git accepts any unambiguous prefix of a long option (--outp = --output).
      const name = arg.split('=')[0];
      if (GUARD_DENIED_LONG.some((d) => d === name || (name.length >= 3 && d.startsWith(name)))) return `option ${name} is not allowed`;
    } else if (/^-[^-]/.test(arg)) {
      // A short-option cluster; option values attached to it count too, which
      // only ever over-denies.
      for (const ch of arg.slice(1)) if (GUARD_DENIED_SHORT.has(ch)) return `option -${ch} is not allowed`;
    }
  }
  return null;
}

const AGENT_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Who is working here: the agent identity of a directory inside this
 * workspace. Linked worktrees of a declared repository resolve through the
 * main clone (git common dir), so their group/repo is the real repository even
 * when the worktree folder is named after a branch. Returns null outside the
 * workspace's repositories.
 */
/**
 * The ownership marker of a worktree. Markers are keyed by the path the worktree
 * was created at; Git reports the resolved path (/var vs /private/var on macOS),
 * so fall back to comparing resolved paths.
 */
function findWorktreeMarker(gitCommonDir, dir) {
  if (!gitCommonDir) return null;
  const file = markerPath(gitCommonDir, dir);
  const direct = readJson(file, null);
  if (direct) return { marker: direct, file };
  const folder = path.join(gitCommonDir, 'gojo-worktrees');
  const want = realpathLoose(dir);
  for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
    const found = readJson(path.join(folder, name), null);
    if (found?.path && realpathLoose(found.path) === want) return { marker: found, file: path.join(folder, name) };
  }
  return null;
}

function worktreeIdentity(ws, domain, dir = process.cwd()) {
  const top = gitText(dir, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const gitDir = gitText(dir, ['rev-parse', '--absolute-git-dir']);
  const common = gitText(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const branch = gitText(dir, ['branch', '--show-current']) || null;
  if (realpathLoose(top) === realpathLoose(ws)) return { kind: 'workspace', agent: `workspace/${path.basename(ws)}`, path: top, branch };
  const linked = Boolean(gitDir && common && realpathLoose(gitDir) !== realpathLoose(common));
  // The first entry of `git worktree list` is the main working tree, wherever its
  // Git data lives (a submodule's Git directory is under the workspace's .git/modules).
  const listed = linked ? gitText(top, ['worktree', 'list', '--porcelain']) : null;
  let main = linked ? (/^worktree (.+)$/m.exec(listed || '')?.[1] || path.dirname(common)) : top;
  // An absorbed submodule lists its Git directory as the main worktree; its real
  // working tree is recorded in core.worktree, relative to that Git directory.
  if (linked && common && realpathLoose(main) === realpathLoose(common)) {
    const r = spawnSync('git', ['--git-dir', common, 'config', 'core.worktree'], { encoding: 'utf8' });
    const wt = r.status === 0 ? (r.stdout || '').trim() : '';
    if (wt) main = path.resolve(common, wt);
  }
  let group; let repo;
  const topLevel = [...topLevelRepos(ws, domain).values()].find((t) => realpathLoose(t.source) === realpathLoose(main));
  if (topLevel) ({ group, repo } = topLevel);
  else {
    const root = realpathLoose(safeDomainPath(ws, domain.repositories.root, 'repositories.root'));
    const parts = path.relative(root, realpathLoose(main)).split(path.sep);
    if (parts.length !== 2 || parts.some((p) => !AGENT_NAME_RE.test(p) || p === '..' || p === '.')) return null;
    [group, repo] = parts;
  }
  if (!linked) return { kind: 'main', group, repo, task: null, agent: `${repo}/main`, path: top, branch, managed: false };
  const marker = findWorktreeMarker(common, top)?.marker ?? null;
  const task = marker?.task && AGENT_NAME_RE.test(marker.task) ? marker.task : path.basename(top);
  return {
    kind: 'worktree', group, repo, task, agent: `${repo}/${task}`, path: top, branch,
    managed: marker?.created_by === 'gojo',
  };
}

/** Linked worktrees of every main clone, grouped by the real repository. */
function groupedWorktrees(ws, domain) {
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  const declaredPaths = new Set(repositoryEntries(domain).map((item) => slashTrim(normalizeRepo(item).path)));
  const groups = [];
  if (!fs.existsSync(root)) return groups;
  for (const group of fs.readdirSync(root).sort()) {
    const groupDir = path.join(root, group);
    if (!fs.statSync(groupDir).isDirectory()) continue;
    for (const repo of fs.readdirSync(groupDir).sort()) {
      const source = path.join(groupDir, repo);
      if (!fs.existsSync(path.join(source, '.git'))) continue;
      const r = spawnSync('git', ['-C', source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
      if (r.status !== 0) continue;
      const worktrees = [];
      for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
        const wt = /^worktree (.+)$/m.exec(block)?.[1];
        if (!wt || realpathLoose(wt) === realpathLoose(source) || !fs.existsSync(wt)) continue;
        const id = worktreeIdentity(ws, domain, wt);
        if (id?.kind !== 'worktree') continue;
        worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
      }
      if (worktrees.length) {
        const declared = declaredPaths.has(path.relative(ws, source).split(path.sep).join('/'));
        groups.push({ group, repo, declared, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) {
    if (!fs.existsSync(path.join(top.source, '.git'))) continue;
    const r = spawnSync('git', ['-C', top.source, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
    if (r.status !== 0) continue;
    const worktrees = [];
    for (const block of r.stdout.split(/\n\n+/).filter(Boolean)) {
      const wt = /^worktree (.+)$/m.exec(block)?.[1];
      if (!wt || realpathLoose(wt) === realpathLoose(top.source) || !fs.existsSync(wt)) continue;
      const id = worktreeIdentity(ws, domain, wt);
      if (id?.kind !== 'worktree') continue;
      worktrees.push({ agent: id.agent, task: id.task, branch: id.branch, path: path.relative(ws, wt) || '.', managed: id.managed });
    }
    if (worktrees.length) groups.push({ group: top.group, repo: top.repo, declared: true, worktrees: worktrees.sort((a, b) => a.task.localeCompare(b.task)) });
  }
  return groups;
}

/** Shell lines for `eval`: every value is a validated name or a quoted path. */
function identityShellLines(id) {
  const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
  const lines = [`GOJO_AGENT=${q(id.agent)}`, `GOJO_AGENT_KIND=${q(id.kind)}`];
  if (id.group) lines.push(`GOJO_GROUP=${q(id.group)}`, `GOJO_REPO=${q(id.repo)}`);
  if (id.task) lines.push(`GOJO_TASK=${q(id.task)}`);
  return lines.map((l) => `export ${l}`).join('\n');
}

// Opt-in shell integration: eval "$(gojo shell-init)". The claude function
// never replaces the binary; `command claude` and GOJO_NO_WRAP=1 bypass it.
function cmdShellInit(opts) {
  const shell = opts.positionals[0] || path.basename(process.env.SHELL || 'zsh');
  if (!['zsh', 'bash'].includes(shell)) fail(`unsupported shell '${shell}' (zsh|bash)`);
  process.stdout.write(`# gojo shell integration (${shell}); add to your rc file: eval "$(gojo shell-init ${shell})"
claude() {
  if [ -n "\${GOJO_NO_WRAP:-}" ]; then command claude "$@"; return; fi
  local __gojo_id
  if __gojo_id="$(gojo worktree whoami --shell 2>/dev/null)"; then
    eval "$__gojo_id"
    if [ "\${GOJO_AGENT_KIND:-}" = main ]; then
      printf 'gojo: %s/%s is a read-only main clone; start work with: gojo worktree create %s %s <task>\\n' "$GOJO_GROUP" "$GOJO_REPO" "$GOJO_GROUP" "$GOJO_REPO" >&2
    fi
    if [ "\${GOJO_AGENT_KIND:-}" = worktree ] && [ "\${GOJO_HERDR:-}" = 1 ] && [ -z "\${HERDR_SESSION:-}\${HERDR_SOCKET_PATH:-}" ] && command -v herdr >/dev/null 2>&1; then
      if gojo herdr open "$GOJO_GROUP" "$GOJO_REPO" "$GOJO_TASK"; then
        printf 'gojo: opened %s in herdr; run claude in that tab\\n' "$GOJO_AGENT" >&2
        return 0
      fi
    fi
  fi
  command claude "$@"
}
`);
}

/**
 * Where a Git remote says a repository lives: { group, repo } from the URL
 * alone. Azure DevOps URLs carry organization/project/repo; the organization
 * (the "profile name" prefix) is ignored and the project becomes the group
 * directory. Other hosts use owner/repo. Local paths and unrecognized shapes
 * return null so the caller can fall back.
 */
function remoteLocation(url) {
  let s = String(url || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  let host = '';
  let segments = null;
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(s);
  const scheme = /^(?:ssh|https?|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(s);
  if (scp) { host = scp[1]; segments = scp[2]; }
  else if (scheme) { host = scheme[1]; segments = scheme[2]; }
  else return null;
  host = host.toLowerCase();
  let parts;
  try { parts = segments.split('/').filter(Boolean).map((p) => decodeURIComponent(p)); } catch { return null; }
  let group; let repo;
  const ado = host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com' || host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
    // v3/<organization>/<project>/<repo>
    if (parts[0] === 'v3' && parts.length === 4) [, , group, repo] = parts;
  } else if (ado) {
    // <organization>/<project>/_git/<repo>, or <project>/_git/<repo> on <org>.visualstudio.com
    const git = parts.indexOf('_git');
    if (git >= 1 && git === parts.length - 2) { repo = parts[git + 1]; group = parts[git - 1]; }
  } else if (parts.length === 2) {
    [group, repo] = parts;
  }
  const safe = (v) => typeof v === 'string' && AGENT_NAME_RE.test(v) && v !== '.' && v !== '..';
  if (safe(group) && safe(repo)) return { group, repo };
  // A recognized Azure DevOps URL that does not yield safe directory names must
  // not silently land in the team directory.
  return ado ? { invalid: true } : null;
}

/** First of `candidates` that exists as a branch on the remote; null when none. */
function detectRemoteBranch(url, candidates) {
  const refs = candidates.map((c) => `refs/heads/${c}`);
  const r = spawnSync('git', ['ls-remote', '--heads', '--', url, ...refs], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) {
    fail(`could not reach ${maskGitUrl(url)} to look for ${candidates.join(' or ')}: ${maskTextUrls((r.stderr || r.error?.message || '').trim().slice(-300))}\n  pass --ref BRANCH to skip the check`);
  }
  const found = new Set((r.stdout || '').split(/\r?\n/).map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1]).filter(Boolean));
  return candidates.find((c) => found.has(c)) || null;
}

/**
 * Fail before domain.json changes when the repository a local folder would be adopted into
 * is unusable. Returns the remote's branch names (so the wiki branch check needs no second call).
 */
function probeAdoptionRemote(url, ref, rel, kind) {
  const r = spawnSync('git', ['ls-remote', '--heads', '--', url], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const refuse = (reason) => fail(`cannot set the ${kind} repository to ${maskGitUrl(url)}: ${reason}. ${rel}/ has local files that gojo would adopt into it. ${adoptionRecovery(rel, kind)}`);
  if (r.status !== 0) refuse(`cannot reach it (${gitFailureReason(r.stderr || r.error?.message, 'ls-remote failed')})`);
  const heads = new Set((r.stdout || '').split(/\r?\n/).map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1]).filter(Boolean));
  if (!heads.size) refuse('it has no commits; push an initial commit first');
  if (ref && !heads.has(ref)) refuse(`there is no branch ${ref} on it`);
  return heads;
}

/** --ref, else the first branch of `candidates` on the remote, else ask (interactive) or fail. */
async function resolveRemoteRef(url, explicit, candidates, label) {
  if (explicit) return explicit;
  const found = detectRemoteBranch(url, candidates);
  if (found) { note(`${label}: using branch ${found}`); return found; }
  const wanted = candidates.join(' or ');
  if (process.stdin.isTTY) {
    const answer = await askText(`${label}: no ${wanted} branch on ${maskGitUrl(url)}. Branch to use`);
    const problem = gitRefProblem(answer);
    if (problem) fail(`branch ${problem}`);
    return answer;
  }
  return fail(`${label}: ${maskGitUrl(url)} has no ${wanted} branch; pass --ref BRANCH`);
}

// Add or remove a declared repository without hand-editing domain.json. The
// command only rewrites the manifest; `gojo sync` clones and locks it.
async function cmdRepo(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const sub = opts.positionals[0] || 'list';
  const domain = loadDomain(ws);
  const rootRel = String(domain.repositories.root || 'repos').replace(/^\/+|\/+$/g, '');
  const items = [...(domain.repositories.items || []), ...(domain.repositories.wiki || [])].map(normalizeRepo);
  if (sub === 'list' && opts.json) {
    const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
    const rows = items.sort((a, b) => a.path.localeCompare(b.path)).map((item) => {
      const dest = safeDomainPath(ws, item.path, 'repository path');
      const parts = path.relative(root, dest).split(path.sep);
      return {
        path: item.path, group: parts.length === 2 ? parts[0] : null, name: parts[parts.length - 1], url: item.repo ? maskGitUrl(item.repo) : null,
        ref: item.ref || null, description: item.description || null, cloned: fs.existsSync(path.join(dest, '.git')),
      };
    });
    process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return;
  }
  if (sub === 'update') {
    const only = opts.positionals[1] ? slashTrim(opts.positionals[1]) : null;
    const chosen = items.filter((item) => !only || slashTrim(item.path) === only || slashTrim(item.path) === `${rootRel}/${only}`);
    if (!chosen.length) fail(only ? `${only} is not a declared repository (gojo repo list)` : 'no repositories declared');
    // One row per repository, in declaration order: { path, status, reason, from, to }.
    const results = chosen.map((item) => ({ path: item.path, ...updateMainClone(safeDomainPath(ws, item.path, 'repository path'), item.ref, { mask: maskTextUrls }) }));
    const attention = results.filter(needsAttention).length;
    if (attention) process.exitCode = 1; // main clones are read-only: any skip is an anomaly
    if (opts.json) { process.stdout.write(`${JSON.stringify(results, null, 2)}\n`); return; }
    for (const r of results) note(formatUpdateRow(r));
    if (results.some((r) => r.status === 'updated')) note('next: gojo sync --update-lock (pins the new commits; ask before committing a shared lock)');
    if (attention) note(`${attention} ${attention === 1 ? 'repository needs' : 'repositories need'} attention (gojo repo update --json for details)`);
    return;
  }
  if (sub === 'list') {
    if (!items.length) note('no repositories declared (gojo repo add <url>)');
    for (const item of items.sort((a, b) => a.path.localeCompare(b.path))) {
      process.stdout.write(`${item.path}${item.repo ? `  ${maskGitUrl(item.repo)}` : '  (local directory)'}${item.ref ? `  [${item.ref}]` : ''}\n`);
    }
    return;
  }
  if (sub === 'add') {
    let target = opts.positionals[1];
    if (!target) fail('usage: gojo repo add <git-url | group/repo> [--ref BRANCH] [--path PATH] [--group G]');
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(target) && !target.includes(':')) {
      // A group/repo shorthand derives the URL like gojo init does.
      const [group, repo] = target.split('/');
      const base = opts.base || cfg('GOJO_REPO_BASE', '') || (domain.repositories.base ? String(domain.repositories.base) : '');
      if (!base) fail(`${target}: pass a full Git URL, or set repositories.base in domain.json to clone group/repo from it`);
      target = `${String(base).replace(/\/+$/, '')}/${group}/${repo}`;
    }
    assertGitSource(target, 'repository');
    let pathRel = opts.path ? String(opts.path).replace(/^\/+|\/+$/g, '') : '';
    if (!pathRel) {
      // <root>/<group>/<repo> straight from the URL: for Azure DevOps the group
      // is the project and the organization prefix is ignored. --group wins;
      // unrecognized URLs fall back to the team name.
      const located = remoteLocation(target);
      if (located?.invalid) fail(`${maskGitUrl(target)}: cannot derive a directory from this Azure DevOps URL (project or repository name is not a plain name); pass --path ${rootRel}/<group>/<repo>`);
      const m = /[:/]([^/:]+?)(?:\.git)?\/?$/.exec(target);
      const name = located?.repo || (m ? m[1] : '');
      if (!name || !AGENT_NAME_RE.test(name)) fail(`${target}: cannot derive a repository name; pass --path ${rootRel}/<group>/<repo>`);
      const groupDir = opts.group || located?.group || (domain.teamName ? String(domain.teamName) : '');
      pathRel = groupDir ? `${rootRel}/${groupDir}/${name}` : `${rootRel}/${name}`;
    }
    const resolved = safeDomainPath(ws, pathRel, 'repository path');
    const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
    const reserved = reservedDestinationProblem(ws, resolved, worktreeRoot);
    if (reserved) fail(`repository path ${pathRel} ${reserved}`);
    const other = [...(domain.wiki?.repo ? [{ path: domain.wiki.path }] : []), ...(domain.artifacts?.repo ? [{ path: domain.artifacts.path }] : []),
      ...items, { path: domain.context.source }]
      .map((item) => normalizeRepo(item).path)
      .find((p) => {
        const a = realpathLoose(safeDomainPath(ws, p, 'comparison path'));
        return a === realpathLoose(resolved) || isWithin(a, realpathLoose(resolved)) || isWithin(realpathLoose(resolved), a);
      });
    if (other) fail(`repository path ${pathRel} overlaps ${other}`);
    if (items.some((item) => normalizeRepo(item).path.replace(/^\/+|\/+$/g, '') === pathRel)) fail(`${pathRel} is already declared`);
    if (opts.ref) { const p = gitRefProblem(opts.ref); if (p) fail(`--ref ${p}`); }
    // Every check above is local; only now look at the remote (develop, then master, then main).
    const ref = await resolveRemoteRef(target, opts.ref, ['develop', 'master', 'main'], pathRel);
    const entry = { path: pathRel, repo: target, ref };
    updateDomain(ws, (current) => {
      current.repositories ||= { root: rootRel };
      current.repositories.items ||= [];
      if (current.repositories.items.some((item) => normalizeRepo(item).path === pathRel)) fail(`${pathRel} is already declared`);
      current.repositories.items.push(entry);
      current.repositories.items.sort((a, b) => normalizeRepo(a).path.localeCompare(normalizeRepo(b).path));
      return current;
    });
    say(`declared ${pathRel} → ${maskGitUrl(target)} (${ref})`);
    note(domain.repositories.submodules === false
      ? 'next: gojo sync --update-lock   (clones it and pins the commit in domain.lock.json; this workspace keeps repositories as inventory-only gitlinks)'
      : 'next: gojo sync --update-lock   (clones it, registers it as a workspace submodule and pins the commit in domain.lock.json)');
    return;
  }
  if (sub === 'remove') {
    const target = opts.positionals[1];
    if (!target) fail('usage: gojo repo remove <path|group/repo> [--force]');
    const norm = (p) => String(p).replace(/^\/+|\/+$/g, '');
    const match = (item) => { const p = normalizeRepo(item).path; return norm(p) === norm(target) || (norm(p).endsWith(`/${norm(target)}`)); };
    const hits = items.filter(match);
    if (!hits.length) fail(`${target} is not declared in ${domainFile(ws)}`);
    if (hits.length > 1) fail(`${target} matches ${hits.length} repositories (${hits.map((h) => normalizeRepo(h).path).join(', ')}); pass the full path`);
    const pathRel = normalizeRepo(hits[0]).path;
    const dest = safeDomainPath(ws, pathRel, 'repository path');
    if (fs.existsSync(path.join(dest, '.git')) && !opts.force) {
      const dirty = spawnSync('git', ['-C', dest, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '';
      if (dirty.trim()) fail(`${pathRel} has uncommitted changes; commit them or pass --force`);
    }
    updateDomain(ws, (current) => {
      const keep = (item) => !match(item);
      current.repositories.items = (current.repositories.items || []).filter(keep);
      if (current.repositories.wiki) current.repositories.wiki = current.repositories.wiki.filter(keep);
      current.repositories.items.sort((a, b) => normalizeRepo(a).path.localeCompare(normalizeRepo(b).path));
      return current;
    });
    say(`removed ${pathRel} from ${domainFile(ws)}`);
    if (fs.existsSync(dest)) note(`clone: left on disk at ${dest}; delete it yourself if you want the space back`);
    if (workspaceIsGitRoot(ws) && (gitText(ws, ['ls-files', '--stage', '--', slashTrim(pathRel)]) || '').startsWith('160000 ')) {
      note(`submodule: ${pathRel} is still registered; ${domain.repositories.submodules === false ? 'gojo publish' : 'gojo sync'} unregisters it`);
      const modulesFile = path.join(ws, '.gitmodules');
      const [moduleName] = fs.existsSync(modulesFile) ? gitmodulesNamesForPaths(fs.readFileSync(modulesFile, 'utf8'), [slashTrim(pathRel)]) : [];
      const absorbed = path.join(ws, '.git', 'modules', moduleName || slashTrim(pathRel));
      if (fs.existsSync(absorbed)) note(`git data: ${absorbed} outlives the clone; delete it too if you want that space back`);
    }
    if (fs.existsSync(path.join(dest, '.git'))) {
      const linked = (gitText(dest, ['worktree', 'list', '--porcelain']) || '').split(/\n\n+/)
        .map((block) => /^worktree (.+)$/m.exec(block)?.[1])
        .filter((wt) => wt && realpathLoose(wt) !== realpathLoose(dest) && fs.existsSync(wt));
      if (linked.length) {
        note(`worktrees: ${linked.length} linked task worktree${linked.length === 1 ? '' : 's'} keep working until removed; remove each with git -C ${dest} worktree remove <path>`);
        for (const wt of linked) note(`  ${wt}`);
      }
    }
    note('next: gojo sync --update-lock   (drops its domain.lock.json entry and unregisters the gitlink)');
    return;
  }
  return fail(`unknown repo subcommand: ${sub} (list|add|remove|update)`);
}

/** Create one task worktree (`gojo worktree create` and `gojo task start --worktrees`). */
function createTaskWorktree(ws, domain, policy, topLevel, group, repo, task, { base = '', lockedBase = false } = {}) {
  const source = worktreeSource(ws, domain, group, repo);
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const lock = readDomainLock(ws, false);
  if (lock) {
    const problems = lockIdentityProblems(ws, domain, lock);
    if (problems.length) fail(`cannot create a reproducible worktree with a stale lock:\n  - ${problems.join('\n  - ')}`);
  }
  const repoPath = `${domain.repositories.root}/${group}/${repo}`.replaceAll(path.sep, '/');
  const lockedCommit = lock?.repositories?.[repoPath]?.commit;
  const taskDir = taskDirectoryName(task, policy);
  const dest = worktreeDestination(ws, domain, group, repo, task, taskDir);
  ensureDomainIgnores(ws, domain);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  return createLifecycleWorktree({
    ws, source, sourceGitDir, group, repoName: repo, branch: task, destination: dest,
    baseOverride: base || '', lockedCommit: lockedCommit || '', useLockedBase: Boolean(lockedBase), policy,
    topLevel: topLevel.has(`${group}/${repo}`),
  });
}

async function cmdWorktree(opts) {
  const sub = opts.positionals[0] || 'list';
  const ws = opts.workspacePath || workspaceDir();
  let herdr = null;
  if (sub === 'create' && opts.herdr) {
    // Preflight before anything that can touch Git, including Git-backed profile resolution in loadDomain.
    herdr = await herdrClient();
    await herdrPreflight(herdr);
  }
  const domain = loadDomain(ws);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const topLevel = topLevelRepos(ws, domain);
  // `gojo worktree create artifacts <task>` is shorthand for `... artifacts <folder> <task>`.
  if (['create', 'path', 'context-path', 'remove'].includes(sub) && opts.positionals.length === 3) {
    const top = [...topLevel.values()].find((t) => t.group === opts.positionals[1]);
    if (top) opts.positionals.splice(2, 0, top.repo);
  }
  if (sub === 'guard') {
    const group = opts.positionals[1];
    const repo = opts.positionals[2];
    const gitArgs = opts.positionals.slice(3);
    if (!group || !repo || !gitArgs.length) fail('usage: gojo worktree guard <group> <repo> <git-subcommand> [args...]');
    const source = worktreeSource(ws, domain, group, repo);
    if (!fs.existsSync(path.join(source, '.git'))) fail(`main clone is not a Git repository: ${source}`);
    if (!topLevel.has(`${group}/${repo}`) && policy.repositoryGroups.length && !policy.repositoryGroups.includes(group)) fail(`${group}/${repo}: group is not allowed by worktree policy`);
    const denied = guardDenial(gitArgs);
    if (denied) fail(`main clone is read-only: git ${gitArgs.join(' ')} is not allowed in ${source} (${denied}); use a task worktree`);
    note(`allowed: git ${gitArgs.join(' ')} (read-only main-clone operation)`);
    return;
  }
  if (sub === 'create') {
    const group = opts.positionals[1];
    const repo = opts.positionals[2];
    const task = opts.positionals[3];
    if (!group || !repo || !task) fail('usage: gojo worktree create <group> <repo> <task> [--base ref] [--locked-base] [--herdr] | gojo worktree create artifacts|wiki <task>');
    const source = worktreeSource(ws, domain, group, repo);
    if (herdr && (!herdrRepoDeclarations(ws, domain).has(`${group}/${repo}`) || !isMainCheckout(source))) {
      fail(`${group}/${repo}: --herdr requires a declared main checkout`);
    }
    const result = createTaskWorktree(ws, domain, policy, topLevel, group, repo, task, { base: opts.base, lockedBase: opts.lockedBase });
    say(`created worktree ${result.destination}`);
    note(`branch:  ${result.branch}`);
    note(`base:    ${result.baseRef} (${result.commit})`);
    note(`owner:   ${result.marker}`);
    note(`context: ${result.context}`);
    if (herdr) {
      const repoInfo = herdrRepoDeclarations(ws, domain).get(`${group}/${repo}`);
      const target = `${group}/${repo}:${path.basename(result.destination)}`;
      let opened;
      try { opened = { target, ...(await herdrOpenTask(herdr, repoInfo, { destination: result.destination }, opts)) }; }
      catch (e) { opened = { target, status: 'error', reason: e.message }; }
      reportHerdr([opened], opts);
      if (process.exitCode) warn(`the worktree was created; retry the herdr tab with: gojo herdr open ${group} ${repo} ${task}`);
    }
    return;
  }
  if (sub === 'path') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree path <group> <repo> <task>');
    process.stdout.write(`${worktreeDestination(ws, domain, group, repo, task, taskDirectoryName(task, policy))}\n`);
    return;
  }
  if (sub === 'context-path') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree context-path <group> <repo> <task>');
    const taskDir = taskDirectoryName(task, policy);
    worktreeParts(group, repo, task);
    process.stdout.write(`${ensureActiveContext(ws, policy.contextRoot, group, repo, taskDir)}\n`);
    return;
  }
  if (sub === 'list') {
    const groups = groupedWorktrees(ws, domain);
    if (opts.json) { process.stdout.write(`${JSON.stringify(groups, null, 2)}\n`); return; }
    if (!groups.length) { note('no task worktrees'); return; }
    for (const g of groups) {
      process.stdout.write(`${g.group}/${g.repo}  (${g.worktrees.length} worktree${g.worktrees.length === 1 ? '' : 's'})${g.declared === false ? '  (undeclared)' : ''}\n`);
      const width = Math.max(...g.worktrees.map((w) => w.agent.length));
      for (const w of g.worktrees) {
        process.stdout.write(`  ${w.agent.padEnd(width)}  ${w.branch || '(detached)'}  ${w.path}${w.managed ? '' : '  (not created by gojo)'}\n`);
      }
    }
    return;
  }
  if (sub === 'remove') {
    const [, group, repo, task] = opts.positionals;
    if (!group || !repo || !task) fail('usage: gojo worktree remove <group> <repo> <task> [--force] | gojo worktree remove artifacts|wiki <task>');
    const source = worktreeSource(ws, domain, group, repo);
    const result = removeTaskWorktree(source, worktreeDestination(ws, domain, group, repo, task, taskDirectoryName(task, policy)), { force: Boolean(opts.force) });
    say(`removed worktree ${result.destination}`);
    note(result.branch ? (result.branchDeleted ? `branch ${result.branch} deleted (it was merged)` : `branch ${result.branch} kept (delete it with git branch -D when you no longer need it)`) : 'no branch');
    note(`notes kept in ${ensureActiveContextPath(ws, policy, group, repo, taskDirectoryName(task, policy))}`);
    return;
  }
  if (sub === 'prune') {
    const report = pruneWorktrees(ws, domain, opts);
    if (opts.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); return; }
    for (const line of report.pruned) note(`pruned ${line}`);
    for (const label of report.merged) note(`${opts.apply ? 'removed' : 'would remove'} ${label} (merged)`);
    for (const line of report.kept) note(`kept ${line}`);
    if (opts.merged && report.merged.length && !opts.apply) note('dry run: add --apply to remove the merged worktrees');
    if (!report.pruned.length && !report.merged.length && !report.kept.length) note('nothing to prune');
    return;
  }
  if (sub === 'whoami') {
    const id = worktreeIdentity(ws, domain, process.cwd());
    if (!id) { if (!opts.shell) warn('not inside this gojo workspace or one of its repositories'); process.exitCode = 1; return; }
    if (opts.shell) { process.stdout.write(`${identityShellLines(id)}\n`); return; }
    if (opts.json) { process.stdout.write(`${JSON.stringify(id, null, 2)}\n`); return; }
    process.stdout.write(`${id.agent}\n`);
    if (id.kind === 'main') warn(`${id.group}/${id.repo} is a read-only main clone; start work with: gojo worktree create ${id.group} ${id.repo} <task>`);
    return;
  }
  return fail(`unknown worktree subcommand: ${sub} (guard|create|remove|prune|path|context-path|list|whoami)`);
}

function syncDomainApmPackages(domain, ws = workspaceDir()) {
  const packages = (domain.skills || []).filter((item) => item.source === 'apm');
  if (!packages.length) return;
  assertWorkspaceStillTrusted(ws);
  if (!haveCmd('apm')) fail('apm CLI not found; install APM or rerun with --no-plugins');
  for (const item of packages) {
    say(`APM package ${item.package}`);
    const r = runApm(['install', item.package, '-g', '-t', 'claude'], { stdio: 'inherit' });
    if (r.status !== 0) fail(`APM install failed for ${item.package}`);
  }
}

async function syncDomain(opts = {}) {
  refreshProfileSources = Boolean(opts.updateLock);
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  // A locally scaffolded workspace is still a Git workspace. Ordinary sync
  // repairs a missing repository; new/resume have already selected branches.
  ensureWorkspaceGit(ws, domain, { username: usernameOverride(opts) });
  ensureSshAccess(ws, [], { bundles: false });
  const domainSha = jsonSha256(rawDomain(ws));
  if (opts.frozen && opts.updateLock) fail('--frozen and --update-lock are mutually exclusive');
  const previous = readDomainLock(ws, opts.frozen);
  let updateLock = !opts.frozen && (opts.updateLock || !previous);
  let lockDeferred = false;
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (updateLock && !previous && opts.noPlugins && profile.sync?.plugins) {
    const unresolved = (pluginConfig().plugins || []).filter((plugin) => plugin.kind === 'git-subdir');
    if (unresolved.length) {
      updateLock = false;
      lockDeferred = true;
      warn(`lockfile deferred until profile Git plugins are resolved: ${unresolved.map((plugin) => plugin.name).join(', ')}`);
    }
  }
  // Fetch/stage Git plugins first so trust covers immutable content, then gate
  // before any repository reconciliation, asset copy, install or registration.
  const preparedPlugins = profile.sync?.plugins && !opts.noPlugins
    ? preparePlugins({ ws, lock: updateLock ? null : previous }) : null;
  preflightDomainAssetTargets(ws, domain);
  await gateWorkspaceTrust(ws, opts);

  if (previous && !updateLock) {
    const problems = lockIdentityProblems(ws, domain, previous);
    if (problems.length) fail(`domain lock is stale:\n  - ${problems.join('\n  - ')}`);
  }
  // Adopt local folders first: a refusal then leaves the workspace untouched, and
  // the later phases see an ordinary clone.
  const adopted = opts.frozen ? new Set() : adoptLocalFolders(ws, domain, updateLock ? null : previous?.repositories);
  if (updateLock) {
    validatePackagePins(ws, domain);
    assertLockableRepositories(ws, domain, true, { adopted });
  }
  if (opts.frozen) {
    const problems = lockedRepositoryProblems(ws, domain, previous, true);
    if (problems.length) fail(`frozen domain check failed:\n  - ${problems.join('\n  - ')}`);
  }

  say(`syncing domain: ${ws} (profile ${activeProfileName(ws)})${opts.frozen ? ' [frozen]' : updateLock ? ' [updating lock]' : ''}`);
  if (ignoredRepositorySubmodules(domain)) warn(IGNORED_SUBMODULES_TEXT);
  // An existing clone whose origin is not the declared URL is reported, not
  // repaired: silently rewriting a remote could repoint someone's checkout.
  for (const problem of existingRepositoryOriginProblems(ws, domain)) {
    if (!problem.missing) warn(`${problem.path}: ${problem.text}; the remote was not changed`);
  }
  ensureDomainIgnores(ws, domain);
  ensureDomainLayout(ws, domain);
  ensureDomainSchemas(ws);
  if (domain.repositories.submodules) syncSubmodules(ws);
  for (const item of repositoryEntries(domain)) {
    const repo = normalizeRepo(item);
    reconcileRepository(ws, item, updateLock ? null : previous?.repositories?.[repo.path], item === domain.wiki ? 'wiki' : null);
  }
  if (!opts.frozen && !opts.deferSubmoduleRegistration) {
    registerDeclaredRepositories(ws, domain);
    unregisterUndeclaredRepositories(ws, domain, new Set(Object.keys(previous?.repositories || {}).map(slashTrim)));
  }
  for (const key of SHARED_FOLDERS) reconcileSharedFolder(ws, domain, key, { deferSubmoduleRegistration: Boolean(opts.deferSubmoduleRegistration) });
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warn(`${domain.wiki.path}/ has ${nonMarkdown.length} non-Markdown file(s); the wiki is Markdown-only, put HTML in ${domain.artifacts.path}/ (gojo doctor lists them)`);
  }
  materializeDomainAssets(ws, domain);
  if (!opts.noAgents) syncAgentFiles(ws, domain);
  if (!opts.noPlugins) syncDomainApmPackages(domain, ws);
  const resolutions = preparedPlugins ? syncPlugins({ ws, prepared: preparedPlugins }) : {};
  if (domain.mcp.enabled && !opts.noMcp) await mcpUp({ ws, nestedTrust: true });

  if (updateLock) {
    // The critical section re-reads both inputs and recomputes the lock under
    // the lock: a concurrent writer must not lose its update to a stale
    // last-writer, and the written lock must match the current domain.json.
    const lockFile = domainLockFile(ws);
    const previousSha = jsonSha256(previous ?? null);
    withFileLock(lockFile, () => {
      if (jsonSha256(rawDomain(ws)) !== domainSha) {
        fail(`${domainFile(ws)} changed while this sync was running; rerun gojo sync --update-lock`);
      }
      const current = readDomainLock(ws, false);
      if (jsonSha256(current ?? null) !== previousSha) {
        fail(`${lockFile} changed while this sync was running; rerun gojo sync --update-lock`);
      }
      writeJson(lockFile, buildDomainLock(ws, domain, current, resolutions || {}), false);
    });
    note(`lockfile: ${lockFile}`);
  } else if (lockDeferred) {
    note('no lock written; rerun gojo sync with plugins enabled to complete the replication contract');
  }
  if (opts.frozen) {
    const problems = lockedRepositoryProblems(ws, domain, previous);
    if (problems.length) fail(`frozen domain verification failed:\n  - ${problems.join('\n  - ')}`);
    note('frozen lock verified');
  } else if (previous && !updateLock) {
    const drift = lockedRepositoryProblems(ws, domain, previous);
    if (drift.length) warn(`repository drift remains (gojo doctor will fail):\n  - ${drift.join('\n  - ')}`);
  }
  note('domain sync complete');
}

/** Refuse a destination inside another workspace or a name another path already owns. */
function assertWorkspaceDestination(dest, before = readGojoSettings()) {
  const outer = workspaceContaining(path.dirname(dest), workspaceEntries(before));
  if (outer && !samePlace(outer.path, dest)) {
    fail(`${dest} would be inside the workspace ${outer.path}; run this from outside it, or pass a directory elsewhere`);
  }
  const clash = workspaceEntries(before).find((entry) => entry.name === path.basename(dest) && !samePlace(entry.path, dest));
  if (clash) fail(`a workspace named '${path.basename(dest)}' is already registered at ${clash.path}; use a directory with a different name`);
}

/** After creating a workspace: it becomes the default only when none works yet, or with --default. */
function finishRegistration(dest, before, opts) {
  const activate = opts.makeDefault || !before.workspace || !fs.existsSync(domainFile(before.workspace));
  if (activate) { setDefaultWorkspace(dest, { teamName: rawDomain(dest)?.teamName }); return; }
  const kept = workspaceEntries(before).find((entry) => path.resolve(entry.path) === path.resolve(before.workspace));
  note(`default stays ${kept?.name || path.basename(before.workspace)}; run gojo workspaces use ${path.basename(dest)} (or pass --default)`);
}

/** Repository name from a Git URL or scp-style path: the last segment without `.git`. */
function repoNameFromGitUrl(url) {
  const tail = String(url).replace(/[?#].*$/, '').replace(/\/+$/, '').split(/[/:\\]/).pop() || '';
  return tail.replace(/\.git$/, '');
}

/**
 * gojo clone <git-url> [dir]: clone a team workspace and run its first sync.
 * The destination is `dir`, else ./<repo-name> in the directory the command runs
 * in, else (--home) <gojo directory>/<repo-name>. A workspace may live anywhere:
 * the registry stores its absolute path. It may not live inside another
 * workspace, where commands would resolve to the outer one.
 */
async function cmdClone(opts) {
  const url = opts.positionals[0] || fail('usage: gojo clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]');
  const dirArg = opts.positionals[1];
  if (opts.home && dirArg) fail('--home and an explicit directory are mutually exclusive');
  assertGitSource(url, 'workspace repository');
  let dest;
  if (dirArg) dest = path.resolve(dirArg);
  else {
    const name = repoNameFromGitUrl(url);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`cannot derive a directory name from the URL; pass one: gojo clone <git-url> <dir>`);
    dest = path.join(opts.home ? workspaceHome() : path.resolve(currentDirectory() || '.'), name);
  }
  dest = posixPath(dest);
  if (fs.existsSync(dest) && (!fs.statSync(dest).isDirectory() || fs.readdirSync(dest).length)) {
    fail(`${dest} already exists and is not empty; pick another directory, or cd there and run gojo init to use it as a workspace`);
  }
  const before = readGojoSettings();
  assertWorkspaceDestination(dest, before);
  opts.workspacePath = dest;
  workspaceOverride = dest;
  await initDomain({ ...opts, positionals: [url], scaffold: false });
  finishRegistration(dest, before, opts);
  note(`cloned into ${dest}; next: cd ${dest} && gojo doctor`);
}

const INIT_SKIP_DIRS = new Set(['node_modules', 'wiki', 'artifacts', 'tasks', 'docs', 'repos', '.worktrees']);

/** Git checkouts already in the directory (one or two levels deep), for `gojo init`. */
function detectLocalRepos(ws) {
  const found = [];
  const isCheckout = (dir) => { try { return fs.statSync(path.join(dir, '.git')).isDirectory(); } catch { return false; } };
  const consider = (rel) => {
    const dir = path.join(ws, rel);
    const origin = gitText(dir, ['remote', 'get-url', 'origin']) || '';
    const branch = gitText(dir, ['symbolic-ref', '-q', '--short', 'HEAD']) || '';
    found.push({ path: rel, ...(origin ? { repo: origin } : {}), ...(branch ? { ref: branch } : {}) });
  };
  const visible = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !INIT_SKIP_DIRS.has(e.name)); } catch { return []; } };
  for (const top of visible(ws)) {
    if (isCheckout(path.join(ws, top.name))) { consider(top.name); continue; }
    for (const inner of visible(path.join(ws, top.name))) if (isCheckout(path.join(ws, top.name, inner.name))) consider(`${top.name}/${inner.name}`);
  }
  // `repos/<group>/<repo>` is gojo's own layout: those are declared normally.
  return found;
}

/** The environment (profile) for a directory: explicit, then what the directory carries, then the machine default. */
function detectInitProfile(ws, opts) {
  if (opts.profile) {
    if (!/^[A-Za-z0-9._-]+$/.test(opts.profile) || !namedProfile(ws, opts.profile)) fail(`environment '${opts.profile}' is not available (gojo profile list)`);
    return { value: opts.profile, why: 'from --profile' };
  }
  const single = path.join(ws, '.gojo', 'profile');
  if (fs.existsSync(path.join(single, 'gojo.json'))) {
    const name = readJson(path.join(single, 'gojo.json'), {})?.name;
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) fail(`${single}/gojo.json has no usable name`);
    return { value: { name, source: 'workspace', path: '.gojo/profile' }, why: 'found .gojo/profile in this directory' };
  }
  const own = [];
  try {
    for (const e of fs.readdirSync(path.join(ws, '.gojo', 'profiles'), { withFileTypes: true })) {
      if (e.isDirectory() && fs.existsSync(path.join(ws, '.gojo', 'profiles', e.name, 'gojo.json'))) own.push(e.name);
    }
  } catch { /* none */ }
  if (own.length === 1) return { value: own[0], why: `found .gojo/profiles/${own[0]} in this directory` };
  if (own.length > 1) fail(`this directory carries several environments (${own.sort().join(', ')}); choose one: gojo init --profile NAME`);
  const fallback = cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || '';
  if (fallback) {
    if (!namedProfile(ws, fallback)) fail(`environment '${fallback}' (your default) is not available (gojo profile list)`);
    return { value: fallback, why: 'your default environment' };
  }
  return { value: DEFAULT_PROFILE, why: 'no environment in this directory; using the bundled base' };
}

/**
 * gojo init: treat the current directory (or --workspace DIR) as a workspace.
 * Writes domain.json with the environment it finds, registers the directory and
 * runs the first sync. Existing checkouts are listed; --repos declares them
 * (which makes them read-only main clones, so it is never implicit).
 * `gojo init <url>` still works for now but is deprecated: use gojo clone.
 */
async function cmdInit(opts) {
  if (opts.positionals[0]) {
    warn('gojo init <url> is deprecated and will be removed; use gojo clone <url> (init now turns the current directory into a workspace)');
    return initDomain(opts);
  }
  const ws = posixPath(path.resolve(opts.workspacePath || currentDirectory() || '.'));
  if (samePlace(ws, os.homedir()) || path.dirname(ws) === ws) fail(`${ws} is too broad to be a workspace; cd into a project folder, or use gojo new`);
  const before = readGojoSettings();
  assertWorkspaceDestination(ws, before);
  opts.workspacePath = ws;
  workspaceOverride = ws;
  const repos = detectLocalRepos(ws);
  if (rawDomain(ws)) {
    note(`${ws} already has a domain.json; registering it and syncing`);
  } else {
    const env = detectInitProfile(ws, opts);
    note(`environment: ${typeof env.value === 'string' ? env.value : env.value.name} (${env.why})`);
    opts.initProfile = env.value;
    if (repos.length && opts.repos) opts.initRepos = repos;
    else if (repos.length) {
      note(`found ${repos.length} existing checkout${repos.length === 1 ? '' : 's'}: ${repos.map((r) => r.path).join(', ')}`);
      note('not declared: gojo treats declared clones as read-only and moves work to worktrees; pass --repos to declare them');
    }
  }
  await initDomain({ ...opts, positionals: [], scaffold: true });
  finishRegistration(ws, before, opts);
  note(`${ws} is a workspace; next: gojo doctor`);
}

async function initDomain(opts) {
  const repo = opts.positionals[0];
  if (!repo && !opts.scaffold) fail('usage: gojo init <workspace-repository> | gojo init --scaffold [--team NAME]');
  const ws = opts.workspacePath || workspaceDir();
  if (repo) {
    if (opts.branch) {
      const problem = gitRefProblem(opts.branch);
      if (problem) fail(`--branch ${problem}`);
    }
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      if (!fs.existsSync(path.join(ws, '.git'))) fail(`${ws} is not empty and is not a Git workspace`);
      note(`using existing workspace ${ws}`);
    } else {
      fs.mkdirSync(path.dirname(ws), { recursive: true });
      say(`cloning workspace ${repo}${opts.branch ? ` (branch ${opts.branch})` : ''}`);
      assertGitSource(repo, 'workspace repository');
      const args = ['clone'];
      if (opts.branch) args.push('--branch', opts.branch);
      args.push('--', repo, ws);
      const r = spawnSync('git', args, { encoding: 'utf8' });
      if (r.status !== 0) fail(`workspace clone failed: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
      // Never pre-checkout gitlinks: an inventory-only superproject (52
      // gitlinks + .gitmodules) would materialize every submodule. Even in
      // submodule mode the domain decides, so initialize after reading it.
      if (rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
    }
  }
  if (!fs.existsSync(domainFile(ws))) {
    if (!opts.scaffold) fail(`${domainFile(ws)} is missing; add it or rerun with --scaffold`);
    fs.mkdirSync(ws, { recursive: true });
    const scaffold = readJson(path.join(HERE, 'domain.example.json'), null);
    if (!scaffold) fail('packaged domain.example.json is invalid');
    scaffold.profile = opts.initProfile || cfg('GOJO_PROFILE', '') || readGojoSettings().defaultProfile || DEFAULT_PROFILE;
    if (opts.initRepos?.length) scaffold.repositories.items = opts.initRepos;
    writeJson(domainFile(ws), scaffold, false);
    const schemaDest = path.join(ws, 'domain.schema.json');
    if (!fs.existsSync(schemaDest)) fs.copyFileSync(path.join(HERE, 'domain.schema.json'), schemaDest);
    note(`created ${domainFile(ws)} with profile ${scaffold.profile}; review the repository declarations`);
  }
  if (opts.team || rawDomain(ws)?.teamName) {
    let domain = rawDomain(ws);
    if (opts.team) {
      if (domain.teamName && domain.teamName !== opts.team) fail(`teamName is already '${domain.teamName}' in ${domainFile(ws)}`);
      workspaceIdentity({ ...domain, teamName: opts.team });
      domain = updateDomain(ws, (current) => {
        if (current.teamName && current.teamName !== opts.team) fail(`teamName is already '${current.teamName}' in ${domainFile(ws)}`);
        if (current.teamName) return null;
        current.teamName = opts.team;
        return current;
      });
    }
    const state = selectWorkspaceBranch(ws, domain, { username: settingsUsername() });
    note(`branches: common ${state.commonBranch}, user ${state.userBranch}; now on ${state.target}`);
  }
  await promptFirstMcpSelection(ws, { interactive: !opts.yes });
  await syncDomain(opts);
  rememberWorkspace(ws, { activate: false });
}

function doctorWikiAndArtifacts(ws, domain, report, warnRow) {
  const wiki = domain.wiki;
  const wikiDir = safeDomainPath(ws, wiki.path, 'wiki.path');
  report(fs.existsSync(wikiDir), `wiki: ${wiki.path} (${wiki.repo ? `own repository ${maskGitUrl(wiki.repo)}` : 'folder in this workspace'})`);
  if (wiki.repo && isAdoptableFolder(wikiDir)) warnRow(`wiki: ${wiki.path}/ is not cloned yet; run gojo sync (local files are adopted, never overwritten)`);
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warnRow(`wiki is Markdown-only; ${nonMarkdown.length} other file(s) (put HTML in ${domain.artifacts.path}/):`);
    for (const rel of nonMarkdown.slice(0, 10)) warnRow(`  ${wiki.path}/${rel}`);
    if (nonMarkdown.length > 10) warnRow(`  ... and ${nonMarkdown.length - 10} more`);
  }
  for (const key of SHARED_FOLDERS) doctorSharedFolder(ws, domain, key, report, warnRow);
  for (const key of ['wiki', ...SHARED_FOLDERS]) {
    const entry = domain[key];
    for (const left of adoptionLeftovers(safeDomainPath(ws, entry.path, `${key}.path`))) {
      warnRow(left.kind === 'prev'
        ? `${entry.path}: your original folder was kept after adoption at ${left.path}; once the clone is checked, remove it with rm -rf '${left.path}'`
        : `${entry.path}: unfinished adoption left ${left.path}; inspect it, then remove it with rm -rf '${left.path}'`);
    }
  }
}

/** User+workspace tasks must stay on user branches, never on the team branch. */
function doctorTaskTiers(ws, domain, warnRow) {
  if (!domain.teamName || gitText(ws, ['rev-parse', '--git-dir']) === null) return;
  const team = domain.teamName;
  if (gitText(ws, ['rev-parse', '--verify', '-q', `refs/heads/${team}`]) === null) return;
  const tracked = gitText(ws, ['ls-tree', '-r', '--name-only', `refs/heads/${team}`, '--', '.gojo/tasks/mine']);
  if (tracked) warnRow(`.gojo/tasks/mine/ is tracked on the team branch ${team}; user+workspace tasks belong on user branches only (gojo task share copies one into the workspace tier)`);
  const here = gitText(ws, ['branch', '--show-current']);
  const dir = path.join(ws, '.gojo', 'tasks', 'mine');
  if (here === team && fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith('.md'))) {
    warnRow(`.gojo/tasks/mine/ has tasks while the team branch ${team} is checked out; switch to your user branch (gojo branch) before committing`);
  }
}

function doctorSharedFolder(ws, domain, key, report, warnRow) {
  const artifacts = domain[key];
  if (!artifacts.repo) { warnRow(sharedUntrackedText(key, artifacts.path)); return; }
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  const cloned = fs.existsSync(path.join(dest, '.git'));
  report(cloned, `${key}: ${artifacts.path} (submodule ${maskGitUrl(artifacts.repo)})${cloned ? '' : isAdoptableFolder(dest) ? ' is not cloned; run gojo sync (local files are adopted, never overwritten)' : ' is not cloned; run gojo sync'}`);
  if (!cloned) return;
  const origin = repositoryOriginProblem(ws, artifacts, dest);
  if (origin?.missing) warnRow(`${artifacts.path}: ${origin.text}`);
  else if (origin) report(false, `${artifacts.path}: ${origin.text}`);
  if (!gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD'])) warnRow(`${artifacts.path} is on a detached HEAD; check out a branch before committing ${key}`);
  if (repositoryDirty(dest)) warnRow(`${artifacts.path} has uncommitted ${key}; commit and push them to share them`);
  const unpushed = Number(gitText(dest, ['rev-list', '--count', 'HEAD', '--not', '--remotes']) || 0);
  if (unpushed) warnRow(`${artifacts.path} has ${unpushed} unpushed commit(s); push them so others can fetch them`);
  if (gitText(ws, ['rev-parse', '--git-dir']) !== null) {
    // Recorded means committed in HEAD: a gitlink that is only staged (or not
    // tracked at all) still disappears for anyone who clones the workspace.
    const recorded = gitText(ws, ['ls-tree', 'HEAD', '--', artifacts.path]) || '';
    if (!recorded.startsWith('160000 ')) warnRow(`${artifacts.path} is not recorded in the workspace repository yet; run gojo publish to record it`);
  }
}

/**
 * Checks for the agent guidance gojo sync maintains. An installed gojo hook that
 * cannot run is a FAIL: Claude Code treats a failing hook as non-blocking, so
 * the main-clone and credential guards would silently be off.
 */
function doctorAgents(ws, domain, warnRow, report) {
  const md = agentsMdState(ws, domain);
  if (md !== 'current') warnRow(`CLAUDE.md gojo block is ${md}; run gojo agents-md (gojo sync does it too)`);
  const health = { workspace: hooksHealth('workspace', ws), user: hooksHealth('user', ws) };
  if (!health.workspace.present && !health.user.present) warnRow('gojo hooks are not installed, so nothing stops an agent editing a main clone; run gojo sync (or gojo hooks install)');
  for (const [scope, h] of Object.entries(health)) {
    if (h.error) report(false, h.error);
    if (!h.present) continue;
    const install = `gojo hooks install${scope === 'user' ? ' --scope user' : ''}`;
    for (const b of h.broken) report(false, `${scope} hook \`${b.command}\` cannot run (${b.reason}): main-clone and credential protections are OFF; run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    if (h.broken.length) continue;
    if (!h.complete) warnRow(`${scope} gojo hooks are incomplete (not every event is registered); run ${install}`);
    else if (h.stale.length) warnRow(`${scope} gojo hooks use a different gojo than this one (${h.stale[0]}); run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    else report(true, `${scope} gojo hooks run (${h.file})`);
  }
  if (!health.user.present && mainCloneDirs(ws, domain).length) {
    warnRow('user-scope gojo hooks are not installed: Claude sessions started inside a main clone or task worktree read only user settings, so nothing guards them; run gojo hooks install --scope user');
  }
}

function doctorDomain(opts = {}) {
  const ws = opts.workspacePath || workspaceDir();
  let failures = 0;
  const rows = [];
  const report = (ok, text) => { rows.push({ level: ok ? 'ok' : 'fail', text }); if (!opts.json) note(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++; };
  const warnRow = (text) => { rows.push({ level: 'warn', text }); if (!opts.json) note(`WARN ${text}`); }; // advisory, never fails the doctor
  if (!opts.json) say(`domain doctor: ${ws}`);
  const incomplete = tryReadIncompleteSetup(ws);
  if (incomplete) warnRow(`incomplete setup: run ${resumeCommand(incomplete.name, ws)}`);
  const shim = claudeHomeShimProblems(ws);
  report(shim.length === 0, shim.length ? shim.join('; ') : 'no .claude-home shim (Claude config: ' + claudeConfigDir() + ')');
  const domain = loadDomain(ws);
  report(fs.existsSync(path.join(activeProfileDir(ws), 'gojo.json')), `profile ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
  const gitignore = fs.existsSync(path.join(ws, '.gitignore')) ? fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').split(/\r?\n/) : [];
  for (const rule of domainIgnoreRules(domain, ws)) report(gitignore.includes(rule), `.gitignore contains ${rule}`);
  const tracked = trackedIgnoredPaths(ws, domain);
  report(tracked.length === 0, tracked.length ? `${tracked.length} ignored path(s) are still tracked; untrack them before relying on ignore rules` : 'no generated local paths tracked');
  for (const [label, p] of [
    ['repositories', safeDomainPath(ws, domain.repositories.root, 'repositories.root')],
    ['docs', safeDomainPath(ws, domain.context.source, 'context.source')],
    ['worktrees', safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true)],
  ]) report(fs.existsSync(p), `${label} directory: ${p}`);
  if (ignoredRepositorySubmodules(domain)) warnRow(IGNORED_SUBMODULES_TEXT);
  doctorWikiAndArtifacts(ws, domain, report, warnRow);
  doctorTaskTiers(ws, domain, warnRow);
  doctorAgents(ws, domain, warnRow, report);
  if (domain.repositories.submodules && fs.existsSync(path.join(ws, '.gitmodules'))) {
    const r = spawnSync('git', ['-C', ws, 'submodule', 'status'], { encoding: 'utf8' });
    const bad = (r.stdout || '').split(/\r?\n/).filter((l) => /^[-U]/.test(l));
    report(r.status === 0 && bad.length === 0, bad.length ? `${bad.length} uninitialized/conflicted submodule(s)` : 'submodules initialized');
  } else if (fs.existsSync(path.join(ws, '.gitmodules'))) {
    report(true, 'submodule reconciliation disabled (inventory-only superproject)');
  }
  const lock = readDomainLock(ws, false);
  const lockedPaths = new Set(Object.keys(lock?.repositories || {}).map(slashTrim));
  for (const rel of undeclaredRepositoryGitlinks(ws, domain)) {
    if (domain.repositories.submodules === false) warnRow(`${rel}: submodule of a repository no longer declared; gojo publish drops it`);
    else if (lockedPaths.has(rel)) warnRow(`${rel}: submodule of a repository no longer declared; run gojo sync to unregister it (gojo publish also drops it)`);
    else warnRow(`${rel}: submodule under ${slashTrim(domain.repositories.root || 'repos')}/ that domain.json does not declare; gojo sync leaves it alone, gojo publish drops it, or remove it yourself with git rm --cached ${rel}`);
  }
  report(Boolean(lock), 'domain.lock.json exists');
  if (lock) {
    const identityProblems = lockIdentityProblems(ws, domain, lock);
    for (const problem of identityProblems) report(false, `lock ${problem}`);
    for (const problem of lockedRepositoryProblems(ws, domain, lock)) report(false, `lock ${problem}`);
    for (const item of lock.packages || []) {
      if (item.pending) warnRow(`locked package ${item.name} is pending plugin resolution; install APM (${APM_INSTALL_URL}) and run gojo sync --update-lock, or use --no-plugins`);
      else report(!(item.source === 'apm' && !item.version) && !(item.source === 'git' && !item.commit), `locked package ${item.name}`);
    }
    if (!identityProblems.length) report(true, 'domain, profile and local assets match lock');
  }
  // With a lock, lockedRepositoryProblems has already reported origin
  // mismatches; a missing origin is informational either way.
  for (const problem of existingRepositoryOriginProblems(ws, domain)) {
    if (problem.missing || !lock) report(problem.missing, `${problem.path}: ${problem.text}`);
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const p of pluginConfig().plugins || []) {
      report(fs.existsSync(path.join(claudeSkillsDir(), p.name, 'SKILL.md')), `mandatory plugin ${p.name}`);
    }
  }
  for (const row of sshAccessRows(ws)) {
    if (row.status === 'network') warnRow(row.text);
    else report(row.status === 'ok', row.text);
  }
  // Advisory only: no network, and an invalid declaration is reported elsewhere.
  try {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    const cacheRoot = bundleCacheRoot(stateDir(), ws, activeProfileDir(ws));
    const neverSynced = declaredBundleSources(ws, manifest, domain).filter((src) => !bundleSourceSynced(cacheRoot, src));
    if (neverSynced.length) warnRow(`bundle source(s) never synced: ${neverSynced.map((src) => maskRepository(src.repository)).join(', ')}; run gojo mcp bundle sync`);
  } catch { /* an invalid bundle source declaration is reported elsewhere */ }
  if (domain.mcp.enabled) {
    const t = mcpTarget(ws);
    report(gwRunning(t), `MCP gateway ${gatewayBase()}`);
    // domain.json mcp.servers is what this workspace needs to work.
    const { rows, unknown } = mcpInventory(ws);
    for (const n of unknown) report(false, `needed MCP ${n}: environment ${activeProfileName(ws)} does not provide it`);
    for (const r of rows.filter((x) => x.needed)) {
      const why = r.unavailable ? `: unavailable here (${r.unavailable})`
        : r.configured ? '' : `: not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''} - gojo add-mcp ${r.name}`;
      report(!r.unavailable && r.configured, `needed MCP ${r.name}${why}`);
    }
  }
  if (failures) process.exitCode = 1;
  else if (!opts.json) note('all domain checks passed');
  if (opts.json) process.stdout.write(`${JSON.stringify({ ok: failures === 0, failures, warnings: rows.filter((r) => r.level === 'warn').length, workspace: ws, checks: rows }, null, 2)}\n`);
}

// Every MCP comes from the environment: its mcp-catalog.json lists the
// available routes and its bundles/ directory holds their .mcpb files, so they
// ship with the environment package (gojo's bundled profiles, or the
// environment's git repository). A workspace only says which of them it needs
// (domain.json mcp.servers); credentials stay in ~/.gojo.json.
const environmentBundleDir = (ws = workspaceDir()) => path.join(activeProfileDir(ws), 'bundles');
const legacyWorkspaceCatalog = (ws = workspaceDir()) => path.join(ws, '.gojo', 'mcp', 'catalog.json');
const catalogServers = (doc) => {
  if (!doc || typeof doc !== 'object') return {};
  // New-format catalogs carry {"servers": {...}, "hooks": {...}}; older ones are flat.
  if (typeof doc.servers === 'object' && !Array.isArray(doc.servers)) return doc.servers;
  const { hooks, ...flat } = doc;
  return flat;
};
const environmentCatalogFile = (ws = workspaceDir()) => {
  const file = profileAsset('mcp-catalog.json', ws);
  return fs.existsSync(file) ? file : path.join(HERE, 'mcp-catalog.json');
};
const catalogFiles = (ws = workspaceDir()) => [environmentCatalogFile(ws)].filter((f) => fs.existsSync(f));
const environmentCatalog = (ws = workspaceDir()) => catalogServers(readJson(environmentCatalogFile(ws), {}));
const catalog = environmentCatalog;
const routeKind = (def) => (def.mcpb ? 'mcpb' : def.url ? 'http' : 'stdio');

function resolveMcp(arg) {
  const cat = catalog();
  if (cat[arg]) return arg;
  const lower = arg.toLowerCase();
  const exact = Object.keys(cat).find((k) => k.toLowerCase() === lower);
  if (exact) return exact;
  const prefixed = Object.keys(cat).filter((k) => k.toLowerCase().startsWith(lower));
  if (prefixed.length === 1) return prefixed[0];
  fail(`unknown MCP '${arg}'. Run 'gojo mcps' to list the ${Object.keys(cat).length} preconfigured servers.`);
}

async function promptSecret(varName) {
  if (process.env[varName]) return process.env[varName]; // supplied, never echoed
  if (!process.stdin.isTTY) fail(`${varName} is required; set it in the environment or run interactively`);
  process.stdout.write(`  ${varName} (input hidden): `);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (rl._writeToOutput) rl._writeToOutput = () => {}; // do not echo the secret
  const value = (await rl.question('')).trim();
  rl.close();
  process.stdout.write('\n');
  if (!value) fail(`${varName} cannot be empty`);
  return value;
}

/**
 * One row per MCP: available (in the environment), needed (domain.json
 * mcp.servers), configured (credentials stored + Claude Code entry), and
 * whether this machine can serve it (platform / runtime / required values).
 */
function mcpInventory(ws = workspaceDir()) {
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
      unavailable: /^required user_config /.test(unavailable[name] || '') ? '' : unavailable[name] || '',
    };
  });
  const unknown = [...needed].filter((n) => !(n in cat)).sort();
  return { rows, unknown };
}

function cmdMcps(opts = { positionals: [] }) {
  const filter = opts.positionals?.[0] || 'all';
  const views = { all: () => true, available: () => true, needed: (r) => r.needed, configured: (r) => r.configured,
    missing: (r) => r.needed && !r.configured };
  if (!views[filter]) fail(`usage: gojo mcps [available|needed|configured|missing]`);
  const ws = workspaceDir();
  const { rows, unknown } = mcpInventory(ws);
  const env = activeProfileName(ws);
  const needed = rows.filter((r) => r.needed).length;
  const configured = rows.filter((r) => r.configured).length;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ environment: env, available: rows.length, needed, configured, unknown, servers: rows.filter(views[filter]) }, null, 2)}\n`);
    return;
  }
  say(`MCP servers of environment ${env}: ${rows.length} available, ${needed} needed by this workspace, ${configured} configured on this machine`);
  for (const r of rows.filter(views[filter])) {
    const state = r.unavailable ? `unavailable here: ${r.unavailable}`
      : r.configured ? (r.needed ? 'configured' : 'configured (not needed by this workspace)')
      : r.needed ? `NEEDED, not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''}: gojo add-mcp ${r.name}`
      : '';
    note(`${r.name.padEnd(32)} ${r.kind.padEnd(5)} ${(r.needed ? 'needed' : '-').padEnd(7)} ${(r.bundle || '').padEnd(22)} ${state}`);
  }
  for (const n of unknown) warn(`domain.json needs MCP '${n}', which environment ${env} does not provide`);
  if (fs.existsSync(legacyWorkspaceCatalog(ws))) {
    warn(`${legacyWorkspaceCatalog(ws)} is ignored: MCPs now live in the environment (gojo mcp bundle add …)`);
  }
}

// ── MCP gateway supervision ─────────────────────────────────────────────────
// The organization-neutral engine ships with gojo (HERE/mcp/engine.py); the
// routes, policy and credentials contract come from the active profile's
// mcp-catalog.json. One host gateway serves every workspace:
//   engine      ~/.local/share/gojo/gateway/engine.py   (installed copy)
//   runtime     ~/.local/share/gojo/mcp/logs/           (never a workspace)
// Credentials reach the gateway only through its launch environment, and only
// those of the routes the workspace selects (domain.json mcp.servers).
// Keeping runtime state out of the workspace means deleting a workspace can
// never orphan the gateway, and `mcp down` can always find what it started.
const GATEWAY_SCRIPT = 'engine.py';
const mcpMode = () => 'host';
const mcpPort = () => Number(cfg('GOJO_MCP_PORT', '3100'));
const engineSource = () => path.join(HERE, 'mcp', GATEWAY_SCRIPT);
const gatewayHome = () => path.join(stateDir(), 'gateway');
const gatewayRunDir = () => path.join(stateDir(), 'mcp');
const gatewayLogDir = () => path.join(gatewayRunDir(), 'logs');
const gatewayPidFile = () => path.join(gatewayLogDir(), 'custom-mcps.pid');

const manifestMcps = (ws = workspaceDir()) => {
  const raw = rawDomain(ws);
  if (raw) {
    const domain = deepMerge(raw, readDomainLocal(ws));
    if (domain.mcp?.servers) return domain.mcp.servers;
  }
  return [];
};
const neededVars = (names, cat) => [...new Set(names.flatMap((n) => (cat[n] || {}).requiredEnv || []))].sort();

// ── per-machine MCP selection ───────────────────────────────────────────────
// domain.json mcp.servers is the shared set the workspace needs; a machine may
// narrow it in domain.local.json. deepMerge replaces arrays wholesale, so the
// local subset is the effective selection for client registration, gateway
// routes, doctor and credentials with no further plumbing.
function declaredMcpServers(ws = workspaceDir()) {
  return [...new Set(rawDomain(ws)?.mcp?.servers || [])].sort();
}

/**
 * Locked read-modify-write of domain.local.json. `mutate` receives the parsed
 * document and returns the next one (or null to leave it untouched); other
 * machine overrides are preserved, the result is validated before writing, and
 * a symlinked file or parent directory is refused.
 */
function updateDomainLocal(ws, mutate) {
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

function setLocalMcpSelection(ws, names) {
  updateDomainLocal(ws, (doc) => ({ ...doc, mcp: { ...(doc.mcp || {}), servers: [...new Set(names)].sort() } }));
}

function clearLocalMcpSelection(ws) {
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
function parseMcpSelection(answer, { defaults, declared }) {
  const cat = catalog();
  const text = String(answer ?? '').trim();
  if (!text) return { names: defaults };
  const lower = text.toLowerCase();
  if (lower === 'all') return { names: declared };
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

async function askMcpSelection(ws, { defaults, declared = declaredMcpServers(ws) }) {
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
        answer = (await rl.question(`Enable on this machine (comma-separated, all, none) [${defaults.join(', ') || 'none'}]: `)).trim();
      } catch {
        fail('no selection entered; nothing was changed');
      }
      const parsed = parseMcpSelection(answer, { defaults, declared });
      if ('names' in parsed) return parsed.names;
      warn(parsed.error);
    }
  } finally { rl.close(); }
}

function reportMcpSelection(ws, { machineOverride }) {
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
  for (const name of effective) {
    const missing = (cat[name]?.requiredEnv || []).filter((v) => !store[v] && !process.env[v]);
    if (missing.length) note(`missing credentials for ${name}: ${missing.join(', ')} (run gojo add-mcp ${name})`);
  }
  note('client registration follows on the next gojo sync or with gojo mcp clients');
  note('previously registered client entries are not removed when the selection narrows');
}

async function cmdMcpUse(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!rawDomain(ws)) fail(`${domainFile(ws)} is missing; create the workspace first`);
  const flags = [opts.all && '--all', opts.none && '--none', opts.reset && '--reset'].filter(Boolean);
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
  if (opts.all) names = declared;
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
    fail('usage: gojo mcp use <name...>|--all|--none|--reset (interactive selection needs a TTY)');
  }
  setLocalMcpSelection(ws, names);
  reportMcpSelection(ws, { machineOverride: true });
}

/**
 * First-run prompt (TTY only, before the first sync): the shared domain
 * declares MCP routes and this machine has no local selection yet. Writes the
 * same domain.local.json override as `gojo mcp use`; default enables all.
 */
async function promptFirstMcpSelection(ws, { interactive = true } = {}) {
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
  reportMcpSelection(ws, { machineOverride: true });
  return true;
}

function hostPython() {
  for (const c of winNative ? ['python', 'py'] : ['python3', 'python']) if (hasCmd(c)) return c;
  return fail('python 3 not found on the host (the MCP gateway needs it)');
}

const fileHash = (file) => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;

/** Install (or refresh) gojo's copy of the engine; the workspace never holds one. */
function provisionEngine() {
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
function packagesDir() {
  const cands = [cfg('GOJO_MCP_PACKAGES'), path.join(claudeConfigDir(), 'mcp-servers'),
    path.join(os.homedir(), '.claude', 'mcp-servers')].filter(Boolean);
  return cands.find((c) => { try { return fs.statSync(c).isDirectory(); } catch { return false; } }) || null;
}

/**
 * Control handle for the one gateway this gojo installation runs: enough to
 * see, reach and stop it. Needs no workspace, environment or catalog, so
 * `gojo mcp down` works even after the workspace was deleted.
 */
function gatewayControl() {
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
      encoding: 'utf8', cwd: dir, env: process.env, timeout: 60000, ...o,
    }),
  };
}

// The gateway gets a scrubbed environment: operating-system basics, gojo's own
// GOJO_MCP_* controls, and the credentials of the routes this workspace selects.
// Nothing else from ~/.gojo.json or the caller's environment reaches it, and no
// second copy of the credentials is persisted (see gatewayCredentials).
const GATEWAY_ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'TZ',
  'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'PYTHONDONTWRITEBYTECODE']);

function scrubbedGatewayEnv(source = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (GATEWAY_ENV_ALLOW.has(k) || k.startsWith('LC_') || k.startsWith('GOJO_MCP_')) env[k] = v;
  }
  return env;
}

/** Credential names a set of routes uses: requiredEnv plus every ${VAR} in their definitions. */
function routeCredentialNames(names, cat) {
  const out = new Set();
  for (const n of names) {
    const def = cat[n];
    if (!def) continue;
    for (const v of def.requiredEnv || []) out.add(v);
    for (const m of JSON.stringify(def).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)) out.add(m[1]);
  }
  return [...out].filter((v) => ENV_NAME_RE.test(v) && !GATEWAY_ENV_ALLOW.has(v)).sort();
}

/** Values for the selected routes: ~/.gojo.json first, then the caller's environment. */
function gatewayCredentials(names, cat) {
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

const engineSupports = (() => {
  let text = null;
  return (flag) => {
    if (text === null) { try { text = fs.readFileSync(engineSource(), 'utf8'); } catch { text = ''; } }
    return text.includes(`"${flag}"`);
  };
})();

/** The gateway with its catalogs, credentials and expected identity. */
function mcpTarget(ws = workspaceDir()) {
  const control = gatewayControl();
  const { engine, dir } = control;
  const envPath = path.join(dir, '.env');
  const cat = catalog(ws);
  const names = [...new Set(manifestMcps(ws))].sort();
  const creds = gatewayCredentials(names, cat);
  const env = { ...scrubbedGatewayEnv(), ...creds.values };
  // Kafka's Mac native addon is built for Node 24. The gateway accepts a
  // per-route runtime override, so other host tools can keep a newer Node.
  if (!env.GOJO_MCP_NODE && process.platform === 'darwin') {
    const node24 = ['/opt/homebrew/opt/node@24/bin/node', '/usr/local/opt/node@24/bin/node'].find((p) => fs.existsSync(p));
    if (node24) env.GOJO_MCP_NODE = node24;
  }
  const pkgs = packagesDir();
  if (pkgs) env.GOJO_MCP_PACKAGES = pkgs;
  env.GOJO_MCP_BUNDLE_PATH = bundleSearchPath(activeProfileDir(ws), bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)));
  const catalogs = catalogFiles(ws);
  if (!catalogs.length) fail(`environment '${activeProfileName(ws)}' has no mcp-catalog.json`);
  const baseArgs = [...catalogs.flatMap((c) => ['--catalog', c]), ...control.controlArgs,
    '--bundle-cache', path.join(dir, 'bundles')];
  if (pkgs) baseArgs.push('--package-dir', pkgs);
  env.PYTHONDONTWRITEBYTECODE = '1'; // hooks imports must not write __pycache__ into a locked environment
  // Launch contract: serve only the routes this workspace selects, from the
  // scrubbed environment, without reading any dotenv file. An engine without
  // these flags gets the legacy .env, rewritten with only the active set.
  const routeArgs = engineSupports('--routes') && names.length ? ['--routes', ...names] : [];
  const noEnvFile = engineSupports('--no-env-file');
  const serveArgs = [...baseArgs, ...routeArgs, ...(noEnvFile ? ['--no-env-file'] : [])];
  // Control and describe calls are short-lived; they see the same scrubbed
  // environment, and a describe sees only the credentials of the routes it
  // describes (whether a required value is present decides "unavailable").
  const controlEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !Object.hasOwn(creds.values, k)));
  const run = (args, o = {}) => spawnSync(hostPython(), [engine, ...args], {
    encoding: 'utf8', cwd: dir, env: controlEnv, timeout: 120000, ...o,
  });
  const described = new Map();
  return {
    ...control,
    catalog: catalogs[0],
    catalogs,
    profileDir: activeProfileDir(ws),
    envPath,
    env,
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
    get fingerprint() { return this.describe().fingerprint; },
  };
}

/** Salted digest of the credential set a gateway was started with (no values persisted). */
const credentialStateFile = () => path.join(gatewayRunDir(), 'credentials.state');
function credentialDigest(values, salt) {
  const h = crypto.createHash('sha256').update(salt);
  for (const k of Object.keys(values).sort()) h.update(`${k}\0${values[k]}\0`);
  return h.digest('hex');
}
function credentialsChanged(values) {
  const state = readJson(credentialStateFile(), null);
  return !state?.salt || state.digest !== credentialDigest(values, state.salt);
}
function recordCredentials(values) {
  const salt = crypto.randomBytes(16).toString('hex');
  writeJson(credentialStateFile(), { salt, digest: credentialDigest(values, salt) }, false, { mode: 0o600 });
}

/** Remove gateway credential copies gojo itself wrote (legacy .env, launch digest). */
function removeGatewayCredentialFiles() {
  for (const f of [path.join(gatewayRunDir(), '.env'), credentialStateFile()]) fs.rmSync(f, { force: true });
}

const gwRunning = (t) => (t.run(['--status', ...t.controlArgs]).stdout || '').trim() === 'running';

function nodeMajor(t) {
  const r = spawnSync('node', ['-p', 'process.versions.node'], { encoding: 'utf8' });
  return { major: Number(String(r.stdout || '').trim().split('.')[0] || 0),
    version: String(r.stdout || '').trim() || 'not found' };
}

function ensureNodeRuntime() {
  const cur = nodeMajor();
  if (cur.major < 20) warn(`Node ${cur.version} is too old for several stdio MCP packages; install Node 20+ (22 LTS recommended)`);
  return cur;
}

/** One HTTP call to the gateway. */
// A restarted gateway leaves fetch's pooled keep-alive socket dead; the first
// reuse fails with ECONNRESET before the request reaches the new process.
const STALE_SOCKET = new Set(['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);

async function gwRequest(t, method, urlPath, body, seconds = 30, extra = {}, retry = true) {
  const url = `${gatewayBase()}${urlPath}`;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...extra };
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

function parseRpc(text) {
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

async function gwInfo(t, seconds = 10) {
  const r = await gwRequest(t, 'GET', '/', undefined, seconds);
  try { return JSON.parse(r.text); } catch { return null; }
}
/** True when the running gateway is this engine serving exactly these catalogs. */
const sameGateway = (info, t) => Boolean(info && info.fingerprint === t.fingerprint && info.engine_sha256 === t.engineSha256);
const gwRoutes = async (t) => (await gwInfo(t))?.servers || null;

/** MCP initialize handshake: proves the route, its upstream and credentials work. */
async function checkRoute(t, name) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gojo', version: '1' } } });
  const r = await gwRequest(t, 'POST', `/${name}`, body, 90);
  const rpc = parseRpc(r.text);
  // Do not DELETE the session: for stdio routes that kills the upstream
  // process and defeats the gateway's warm pool. Its idle reaper owns cleanup.
  if (r.status === 200 && rpc && rpc.result) return { ok: true, detail: (rpc.result.serverInfo || {}).name || 'ok' };
  return { ok: false, detail: (rpc && rpc.error && rpc.error.message) || r.error || `HTTP ${r.status}` };
}

/**
 * Credentials reach the gateway through its launch environment only. For an
 * engine that still reads a dotenv file, that file is rewritten (0600) with
 * exactly the active set; otherwise any legacy copy is deleted.
 */
function prepareGatewayCredentials(t) {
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
const needsPackages = (cat) => Object.values(cat).some((d) => !d.mcpb && !d.url &&
  (d.command || []).some((a) => /^(\.\/)?mcp-servers[\\/]/.test(String(a))));

function packagesState(t) {
  return { ok: Boolean(t.packages), target: t.packages };
}

function repairPackages(t, cat = catalog()) {
  const st = packagesState(t);
  if (!st.ok && needsPackages(cat)) warn(`no MCP runtime packages directory found (set GOJO_MCP_PACKAGES); stdio routes that need one will fail`);
  return st;
}

/** OS pid listening on the gateway port (works without a pidfile). */
function listenerPid() {
  if (winNative) {
    const r = spawnSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8' });
    const line = (r.stdout || '').split(/\r?\n/).find((l) => new RegExp(`:${mcpPort()}\\s.*LISTENING`).test(l));
    return line ? Number(line.trim().split(/\s+/).pop()) || null : null;
  }
  const r = spawnSync('lsof', ['-nP', `-iTCP:${mcpPort()}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return Number((r.stdout || '').trim().split(/\s+/)[0]) || null;
}

/** Only ever kill a process that really is this gateway engine. */
function pidIsGateway(pid) {
  if (!pid) return false;
  const r = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  const cmd = (r.stdout || '').trim();
  // engine.py (bundled copy), gojo-mcp-gateway (packaged), custom-mcps.py (pre-engine gateway)
  const known = [GATEWAY_SCRIPT, 'gojo-mcp-gateway', 'gojo_mcp_gateway', 'custom-mcps.py'].some((n) => cmd.includes(n));
  return known && (cmd.includes(gatewayHome()) || cmd.includes('--catalog') || cmd.includes('--serve') || cmd.includes('custom-mcps.py'));
}

// Register only routes selected by this workspace. Configuring clients never launches the gateway.
async function syncClients(ws, { nestedTrust = false } = {}) {
  if (['0', 'false', 'no'].includes(cfg('GOJO_MCP_SYNC_CLIENTS', '1').toLowerCase())) {
    note('client configs: not synced (GOJO_MCP_SYNC_CLIENTS=0)');
    return true;
  }
  const selected = [...new Set(manifestMcps(ws))].sort();
  if (!selected.length) { note('client configs: no MCPs declared by the workspace'); return true; }
  const available = environmentCatalog(ws);
  const names = selected.filter((name) => Object.hasOwn(available, name) && !available[name]?.profile);
  const skipped = selected.filter((name) => !names.includes(name));
  if (skipped.length) warn(`not configured (missing or disabled in environment): ${skipped.join(', ')}`);
  if (!names.length) return false;

  if (nestedTrust) assertWorkspaceStillTrusted(ws);
  else await gateWorkspaceTrust(ws);
  // For Git workspaces, keep new machine-local Claude Code settings out of Git.
  // A tracked .mcp.json is user-managed; still configure the two GUI clients.
  const git = (...args) => spawnSync('git', ['-C', ws, ...args], { encoding: 'utf8' });
  let skipCode = false;
  if (fs.existsSync(path.join(ws, '.git'))) {
    if (git('ls-files', '--error-unmatch', '--', '.mcp.json').status === 0) {
      skipCode = true;
      warn('Claude Code: tracked .mcp.json left untouched');
    } else if (git('check-ignore', '-q', '--', '.mcp.json').status !== 0) {
      const exclude = git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude');
      if (exclude.status !== 0) fail('cannot locate Git exclude file for .mcp.json');
      fs.mkdirSync(path.dirname(exclude.stdout.trim()), { recursive: true });
      ensureIgnoreRules(exclude.stdout.trim(), ['/.mcp.json']);
    }
  }
  const r = spawnSync(hostPython(), ['-I', engineSource(), '--client-workspace', ws,
    '--client-base-url', gatewayBase(), ...(skipCode ? ['--skip-code-client'] : []), '--client-routes', ...names], { stdio: 'inherit' });
  if (r.error) warn(`client config sync failed: ${r.error.message}`);
  return !skipCode && !skipped.length && r.status === 0;
}

async function mcpUp({ force = false, verify = false, ws = workspaceDir(), nestedTrust = false } = {}) {
  const t = mcpTarget(ws);
  const cat = catalog(ws);
  say(`MCP gateway: ${t.dir}`);
  note(`engine:  ${t.engine}`);
  note(`profile: ${activeProfileName(ws)} (${t.profileDir})`);
  const names = t.names;
  if (!names.length) {
    // Nothing selected means nothing to serve: never fall back to every route.
    note('this workspace selects no MCP servers (domain.json mcp.servers); gojo add-mcp <name> adds one');
    if (gwRunning(t)) await mcpDown();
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
  if (was && info && !sameGateway(info, t)) {
    note(info.engine_sha256 === t.engineSha256
      ? 'gateway is running a different catalog; restarting it for this profile'
      : 'gateway is running another engine build; restarting it with this one');
    force = true;
  }
  force = force || sync.changed;
  if (!was || force) {
    if (was) await gwShutdown(t, 10);
    for (let i = 0; i < 20 && gwRunning(t); i++) sleep(500);
    const out = openGatewayLog(t.logDir);
    const child = spawn(hostPython(), [t.engine, '--serve', ...t.serveArgs, '--no-sync-clients'], {
      cwd: t.dir, env: t.env, detached: true, stdio: ['ignore', out, out],
    });
    child.unref();
    fs.closeSync(out);
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { up = gwRunning(t); if (!up) sleep(500); }
    if (!up) fail(`gateway did not come up on ${gatewayBase()}; see ${path.join(t.logDir, 'custom-mcps.log')}`);
    recordCredentials(t.credentials.values);
  }
  note(`gateway: running at ${gatewayBase()}${was && !force ? ' (already up)' : ''}`);

  const live = await gwInfo(t);
  if (!sameGateway(live, t)) fail(`gateway is up but serves a different catalog (gateway ${String(live?.fingerprint || 'none').slice(0, 12)}, profile ${t.fingerprint.slice(0, 12)})`);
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

async function mcpCheck(t, names) {
  say(`handshake check (${names.length} server(s))`);
  let bad = 0;
  for (const n of names) {
    const r = await checkRoute(t, n);
    note(`${r.ok ? 'ok  ' : 'FAIL'} ${n.padEnd(32)} ${r.detail}`);
    if (!r.ok) bad++;
  }
  if (bad) process.exitCode = 1;
}

// ── gateway control files ───────────────────────────────────────────────────
// The engine keeps a bearer token beside its installed copy
// (<state>/gateway/token) and a JSON pidfile {pid, started, token} in the log
// dir, both 0600. They are read without following links, only when they are
// private regular files owned by this user, and their contents never printed.
const gatewayTokenFile = () => path.join(gatewayHome(), 'token');
function readPrivateFile(file, maxBytes = 8192) {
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
function gatewayToken() {
  const text = readPrivateFile(gatewayTokenFile(), 4096);
  const token = text?.trim();
  return token && !/\s/.test(token) ? token : null;
}
/** The engine's pidfile, accepted only when its token matches the gateway token. */
function gatewayPidRecord() {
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
async function gwShutdown(t, seconds = 5) {
  const token = gatewayToken();
  if (!token) warn(`no usable gateway token at ${gatewayTokenFile()}; the gateway will refuse a graceful shutdown`);
  return gwRequest(t, 'POST', '/__shutdown', '{}', seconds, token ? { Authorization: `Bearer ${token}` } : {});
}
/** Append-only 0600 gateway log, never through a link; rotated past 5 MiB. */
function openGatewayLog(dir) {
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

async function mcpDown() {
  const t = gatewayControl();
  if (!gwRunning(t)) {
    fs.rmSync(gatewayPidFile(), { force: true });
    removeGatewayCredentialFiles();
    note('gateway is not running');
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
  say('gateway stopped');
}

async function mcpStatus() {
  const t = mcpTarget();
  say('MCP gateway: host');
  note(`engine:   ${t.engine}`);
  note(`runtime:  ${t.dir}`);
  note(`profile:  ${activeProfileName()} (${t.profileDir})`);
  const running = gwRunning(t);
  const info = running ? await gwInfo(t) : null;
  const owned = running && sameGateway(info, t);
  note(`gateway:  ${running ? (owned ? 'running (this profile)' : 'running (different catalog; gojo mcp up will restart it)') : 'stopped'} (${gatewayBase()})`);
  const node = nodeMajor();
  note(`node:     ${node.version}${node.major < 20 ? ' (too old for some stdio servers; install Node 20+)' : ''}`);
  const creds = t.credentials;
  note(`credentials: ${Object.keys(creds.values).length} for ${t.names.length} selected route(s), passed at launch only${creds.missing.length ? `; missing ${creds.missing.join(', ')}` : ''}`);
  const pk = packagesState(t);
  note(`packages: ${pk.ok ? pk.target : 'MISSING (set GOJO_MCP_PACKAGES) - stdio routes may fail'}`);
  const cat = catalog();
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

function cmdMcpImport(opts) {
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

async function cmdMcp(opts) {
  const sub = opts.positionals[0] || 'status';
  if (sub === 'up') return mcpUp({ force: opts.force, verify: opts.verify });
  if (sub === 'restart') return mcpUp({ force: true, verify: opts.verify });
  if (sub === 'down') return mcpDown();
  if (sub === 'status') return mcpStatus();
  if (sub === 'clients') {
    const ws = opts.workspacePath || workspaceDir();
    if (!rawDomain(ws)) fail(`no domain.json in ${ws}`);
    if (!(await syncClients(ws))) process.exitCode = 1;
    return;
  }
  if (sub === 'use') return cmdMcpUse(opts);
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
  return fail(`unknown mcp subcommand: ${sub} (up|down|restart|status|use|clients|check|logs|import|bundle)`);
}

// ── MCP Bundles (.mcpb) ─────────────────────────────────────────────────────
// A bundle is a route of the environment catalog (mcp-catalog.json). Its file
// lives in the environment's bundles/ directory, so it ships with the
// environment package and is pinned by sha256; the engine unpacks it into
// gojo's state dir and launches it from its manifest. Sensitive and required
// user_config values become ${VARS} resolved from ~/.gojo.json, so the catalog
// never holds a credential. Workspaces pick the routes they need with
// `gojo add-mcp <name>` (domain.json mcp.servers).
function inspectBundle(file) {
  const r = gatewayControl().run(['--inspect-bundle', file]);
  if (r.status !== 0) fail((r.stderr || r.stdout || 'not a valid .mcpb bundle').trim().replace(/^gojo-mcp: /, ''));
  return JSON.parse(r.stdout);
}

const bundleEnvVar = (route, key) =>
  `${route}_${key}`.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');

function parseSets(list) {
  const out = {};
  for (const item of list || []) {
    const i = item.indexOf('=');
    if (i < 1) fail(`--set expects key=value, got '${item}'`);
    out[item.slice(0, i)] = item.slice(i + 1);
  }
  return out;
}

/** Bundle files are shared by every route with the same build: <name>-<version>-<sha8>.mcpb. */
const bundleFileName = (b) => `${String(b.name).replace(/[^A-Za-z0-9._-]+/g, '-')}-${String(b.version).replace(/[^A-Za-z0-9._-]+/g, '-')}-${b.sha256.slice(0, 8)}.mcpb`;

function declaredBundleSourcesFor(ws) {
  return declaredBundleSources(ws, readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}), rawDomain(ws) || {});
}

function syncDeclaredBundleSources(ws) {
  const sources = declaredBundleSourcesFor(ws);
  if (!sources.length) return [];
  return syncBundleSources({
    sources, stateDir: stateDir(), cacheRoot: bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)),
    inspectBundle, bundleFileName, log: note,
  });
}

/**
 * `new`/`configure`: bundle sources never block the workspace. --no-mcp skips
 * them entirely; otherwise one failing source warns and the rest still sync.
 * fail() must throw (softErrors) because inspectBundle and the gateway calls
 * inside sync exit the process otherwise.
 */
function syncBundleSourcesForSetup(ws, opts) {
  let sources;
  try { sources = declaredBundleSourcesFor(ws); } catch (error) {
    if (opts.noMcp) return [];
    warn(`${maskRepository(error.message)}; the workspace is usable, retry with gojo mcp bundle sync`);
    return [];
  }
  if (!sources.length) return [];
  if (opts.noMcp) { note('bundle sources skipped (--no-mcp)'); return []; }
  const previousSoftErrors = softErrors;
  softErrors = true;
  try {
    return syncBundleSources({
      sources, stateDir: stateDir(), cacheRoot: bundleCacheRoot(stateDir(), ws, activeProfileDir(ws)),
      inspectBundle, bundleFileName, log: note, nonInteractive: true,
      onSourceError: (source, error) => {
        if (!(error instanceof UserError) && !error?.code) throw error;
        warn(`${maskRepository(error.message)}; the workspace is usable, retry with gojo mcp bundle sync`);
      },
    });
  } finally { softErrors = previousSoftErrors; }
}

/** Delete bundle files no route references any more (only *.mcpb directly inside bundles/). */
function pruneBundleFiles(envDir, doc) {
  const dir = path.join(envDir, 'bundles');
  if (!fs.existsSync(dir)) return [];
  const used = new Set(Object.values(doc.servers).filter((d) => d?.mcpb).map((d) => path.resolve(envDir, d.mcpb)));
  const gone = [];
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    if (f.endsWith('.mcpb') && fs.statSync(full).isFile() && !used.has(full)) { fs.rmSync(full, { force: true }); gone.push(f); }
  }
  return gone;
}

/** The active environment, writable: bundled with gojo, in ~/.gojo, or in the workspace. */
function bundleEnvironment() {
  const ws = workspaceDir();
  if (!fs.existsSync(ws)) fail(`workspace ${ws} does not exist; run 'gojo clone <workspace-repository>' or 'gojo new' first`);
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; run 'gojo init' in that directory first`);
  const dir = activeProfileDir(ws);
  const info = activeProfileInfo(ws);
  if (info.kind === 'git') {
    fail(`environment ${activeProfileName(ws)} comes from git (${info.ref || 'remote'} @ ${String(info.commit || '').slice(0, 12)}); `
      + 'add the bundle in a checkout of that repository and push it - bundles ship with the environment');
  }
  const catFile = path.join(dir, 'mcp-catalog.json');
  const raw = readJsonStrict(catFile, { servers: {} }); // written back below: never replace a corrupt catalog
  const doc = { servers: catalogServers(raw), ...(raw.hooks ? { hooks: raw.hooks } : {}) };
  return { ws, dir, catFile, doc, name: activeProfileName(ws) };
}

/** Map a replaced stdio route's env onto the bundle's user_config (keys are lower-cased env var names). */
function userConfigFromEnv(b, env) {
  const mapped = {};
  const rest = {};
  for (const [k, v] of Object.entries(env || {})) {
    const key = Object.keys(b.user_config).find((u) => u === k.toLowerCase());
    if (!key) { rest[k] = v; continue; }
    const literal = !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(String(v));
    if (b.user_config[key].sensitive && literal) continue; // never carry a literal secret over
    if (String(b.user_config[key].default) === String(v)) continue; // the bundle's default already says so
    mapped[key] = String(v);
  }
  return { mapped, rest };
}

async function cmdMcpBundle(opts) {
  const sub = opts.positionals[1] || 'list';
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
    ensureSshAccess(ws); // the loud path keeps the clear missing-key message setup no longer gives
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
      ...(requiredEnv.length ? { requiredEnv: [...new Set(requiredEnv)].sort() } : {}),
    };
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
  return fail(`unknown bundle subcommand: ${sub} (add|list|inspect|remove)`);
}

async function cmdAddMcp(opts) {
  const arg = opts.positionals[0] || fail('usage: gojo add-mcp <name>[-<env>] [--no-start]');
  const name = resolveMcp(arg);
  const def = catalog()[name];
  const ws = workspaceDir();
  if (!fs.existsSync(ws)) fail(`workspace ${ws} does not exist; run 'gojo clone <workspace-repository>' or 'gojo new' first`);
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; run 'gojo init' in that directory first`);
  say(`configuring MCP ${name}`);
  // What the workspace already runs must be trusted before we add to it, so a
  // pulled shared edit is never blessed by this command.
  await gateWorkspaceTrust(ws, opts);

  // 1. credentials -> local store outside the workspace (0600, no .bak copies)
  const secPath = secretsFile();
  const stored = readSecrets();
  const entered = {};
  for (const v of def.requiredEnv || []) {
    if (!ENV_NAME_RE.test(v)) fail(`catalog route ${name}: requiredEnv '${v}' is not a valid environment variable name`);
    if (stored[v]) note(`${v}: already stored`);
    else entered[v] = await promptSecret(v);
  }
  // Prompting happens outside the lock; the store is re-read under it so a
  // concurrent gojo's writes are merged, never lost.
  const changed = Object.keys(entered).length > 0;
  if (changed) updateSecrets((store) => { Object.assign(store, entered); });
  if (def.requiredEnv?.length) note(`credentials: ${secPath} (outside the workspace, mode 0600)`);

  // 2. Shared domain: route names only, never credentials.
  const manifestPath = domainFile(ws);
  updateDomain(ws, (manifest) => {
    manifest.mcp = { ...(manifest.mcp || {}), servers: [...new Set([...(manifest.mcp?.servers || []), name])].sort() };
    return manifest;
  });
  note(`domain: ${manifestPath} (run gojo sync --update-lock after this shared change)`);
  // The only change since the gate is the route the user named here: record it,
  // or the client sync below would refuse the user's own edit.
  const surface = collectTrustSurface(trustContext(ws, opts));
  if (surface.resolvable) {
    recordOwnEdit({ stateDir: stateDir(), surface, cliVersion: VERSION });
    note(`trusted the added route ${name} for this workspace (gojo trust --show lists it)`);
  }

  // 3. Register clients even if the user does not want to start the gateway.
  if (opts.noStart) {
    if (!(await syncClients(ws))) process.exitCode = 1;
    note('not starting the gateway (--no-start)');
    return;
  }
  await mcpUp({ force: changed });
  const t = mcpTarget();
  const r = await checkRoute(t, name);
  note(`${r.ok ? 'verified' : 'NOT verified'}: ${name} (${r.detail})`);
  if (!r.ok) process.exitCode = 1;
}

/** Secrets from ~/.gojo.json, merged over the current environment. */
function secretEnv() {
  return { ...process.env, ...readSecrets() };
}

/** POSIX single-quoted shell word: safe inside eval for any byte sequence. */
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function cmdEnv(opts) {
  const secrets = readSecrets();
  const names = Object.keys(secrets).sort();
  if (!names.length) { note(`no credentials stored yet (${secretsFile()})`); return; }
  if (!opts.export) {
    say(`${names.length} stored credential(s) in ${secretsFile()}`);
    for (const n of names) note(n);
    note('run `gojo env --export` to emit export lines for: eval "$(gojo env --export)"');
    return;
  }
  // Explicitly requested: values go to stdout, warning to stderr.
  process.stderr.write('warning: printing secrets to stdout; use only inside eval\n');
  for (const n of names) {
    // A key that is not a shell identifier would turn `eval` into command injection.
    if (!ENV_NAME_RE.test(n)) { warn(`skipped ${JSON.stringify(n)}: not a valid environment variable name`); process.exitCode = 1; continue; }
    process.stdout.write(`export ${n}=${shellQuote(secrets[n])}\n`);
  }
}

function cmdRun(opts) {
  const argv = opts.positionals;
  if (!argv.length) fail('usage: gojo run <command> [args...]  (runs with ~/.gojo.json in the environment)');
  const r = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', env: secretEnv(), cwd: workspaceDir() });
  process.exit(r.status === null ? 1 : r.status);
}

// ── mandatory plugins (APM) ─────────────────────────────────────────────────
// APM deploys to the active Claude config home (CLAUDE_CONFIG_DIR, default
// ~/.claude). gojo never uses a per-workspace .claude-home.
const pluginConfig = (ws = workspaceDir()) => {
  const file = profileAsset('plugins.json', ws);
  const source = fs.existsSync(file) ? file : path.join(HERE, 'plugins.json');
  const doc = readJsonStrict(source, { plugins: [] });
  const problems = pluginConfigProblems(doc);
  if (problems.length) fail(`${source} is invalid:\n  - ${problems.join('\n  - ')}`);
  return doc;
};

/**
 * plugins.json comes from a shared profile. Every name becomes a directory
 * under the Claude skills dir or gojo's state, and every path is joined onto a
 * cloned repository, so they are validated before anything is removed or copied.
 */
function pluginConfigProblems(doc) {
  const problems = [];
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.plugins ?? [])) return ['plugins must be an array'];
  const names = new Set();
  (doc.plugins || []).forEach((p, i) => {
    const at = `plugins[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) { problems.push(`${at} must be an object`); return; }
    if (!simpleName(p.name)) problems.push(`${at}.name must be a simple name (letters, digits, . _ -)`);
    else if (names.has(p.name)) problems.push(`${at}.name '${p.name}' is declared twice`);
    else names.add(p.name);
    if (!['git-subdir', 'apm'].includes(p.kind)) problems.push(`${at}.kind must be git-subdir or apm`);
    if (p.aliasOf !== undefined && (!simpleName(p.aliasOf) || p.aliasOf === p.name)) problems.push(`${at}.aliasOf must be another simple skill name`);
    if (p.kind === 'git-subdir') {
      const source = gitSourceProblem(p.repo);
      if (source && source !== 'file') problems.push(`${at}.repo ${source}`);
      const ref = gitRefProblem(p.ref);
      if (ref) problems.push(`${at}.ref ${ref}`);
      if (p.path !== undefined && p.path !== '' && !containedRelative(p.path)) problems.push(`${at}.path must be a relative path inside the repository`);
      if (p.sanitize !== undefined && (!Array.isArray(p.sanitize) || !p.sanitize.every((s) => containedRelative(s) && s !== '.'))) {
        problems.push(`${at}.sanitize must list relative paths inside the plugin`);
      }
    }
    if (p.kind === 'apm' && (typeof p.package !== 'string' || !p.package.trim() || p.package.startsWith('-'))) {
      problems.push(`${at}.package must be a non-empty APM package spec`);
    }
  });
  const mp = doc.marketplace;
  if (mp !== undefined) {
    if (!mp || typeof mp !== 'object' || !simpleName(mp.name)) problems.push('marketplace.name must be a simple name');
    else {
      const source = gitSourceProblem(mp.repo);
      if (source && source !== 'file') problems.push(`marketplace.repo ${source}`);
      // The ref may ride on the repo as `#ref`; ensureMarketplace splits it off
      // before apm sees it, so an embedded ref alone is a valid declaration.
      const hash = typeof mp.repo === 'string' ? mp.repo.lastIndexOf('#') : -1;
      const embedded = hash > 0 ? mp.repo.slice(hash + 1) : '';
      if (mp.ref !== undefined && mp.ref !== '') {
        const ref = gitRefProblem(mp.ref);
        if (ref) problems.push(`marketplace.ref ${ref}`);
      } else if (!embedded) {
        problems.push('marketplace.ref must be a non-empty string (or name it as #ref in marketplace.repo)');
      } else {
        const ref = gitRefProblem(embedded);
        if (ref) problems.push(`marketplace.repo #ref ${ref}`);
      }
    }
  }
  return problems;
}

/** A skill directory gojo may replace: a simple name directly inside the Claude skills dir. */
function skillDir(name) {
  if (!simpleName(name)) fail(`skill name ${JSON.stringify(name)} must be a simple name`);
  return assertNoSymlinkBelow(claudeSkillsDir(), path.join(claudeSkillsDir(), name), `skill ${name}`);
}
const claudeConfigDir = () => cfg('CLAUDE_CONFIG_DIR', path.join(os.homedir(), '.claude'));
const claudeSkillsDir = () => path.join(claudeConfigDir(), 'skills');
const pluginStateRoot = () => path.join(stateDir(), 'plugins');
const pluginStageRoot = () => path.join(pluginStateRoot(), 'staged');

function haveCmd(cmd) { return !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error; }

function runApm(args, opts = {}) {
  const r = spawnSync('apm', args, { encoding: 'utf8', ...opts });
  if (r.error) fail('apm CLI not found; install APM first (see README)');
  return r;
}

function ensureMarketplace(config = pluginConfig()) {
  const mp = config.marketplace;
  if (!mp) return;
  const listed = runApm(['marketplace', 'list']);
  if ((listed.stdout || '').includes(mp.name)) { note(`apm marketplace: ${mp.name} (registered)`); return; }
  // `apm marketplace add` refuses a repo#ref value combined with --ref, so the
  // ref is split out of the repo spec and passed only through --ref.
  const hash = mp.repo.lastIndexOf('#');
  const base = hash > 0 ? mp.repo.slice(0, hash) : mp.repo;
  const embedded = hash > 0 ? mp.repo.slice(hash + 1) : '';
  const ref = mp.ref || embedded;
  say(`registering APM marketplace ${mp.name} at ${base}${ref ? ` (${ref})` : ''}`);
  const r = runApm(['marketplace', 'add', base, '--name', mp.name, ...(ref ? ['--ref', ref] : [])]);
  if (r.status !== 0) fail(`could not register APM marketplace ${mp.name}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
  note(`apm marketplace: ${mp.name} (registered)`);
}

function pluginSourceDir(plugin) {
  const slug = path.basename(plugin.repo || 'plugin').replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'plugin';
  const key = crypto.createHash('sha256').update(`${plugin.repo}#${plugin.ref}`).digest('hex').slice(0, 8);
  return path.join(pluginStateRoot(), 'sources', `${slug}-${plugin.ref.replace(/[^A-Za-z0-9._-]+/g, '-')}-${key}`);
}

function stageGitPlugin(plugin, lockedCommit = null) {
  const src = pluginSourceDir(plugin);
  assertGitSource(plugin.repo, `plugin ${plugin.name}`);
  if (lockedCommit) {
    assertCommit(lockedCommit, `domain.lock.json profile:${plugin.name}`);
    if (!fs.existsSync(path.join(src, '.git'))) {
      fs.mkdirSync(path.dirname(src), { recursive: true });
      say(`fetching ${plugin.name} from ${plugin.repo} for locked commit`);
      const clone = spawnSync('git', ['clone', '--no-checkout', '--', plugin.repo, src], { encoding: 'utf8' });
      if (clone.status !== 0) fail(`could not fetch ${plugin.name}: ${(clone.stderr || '').trim().slice(-400)}`);
    }
    const present = spawnSync('git', ['-C', src, 'cat-file', '-e', `${lockedCommit}^{commit}`], { encoding: 'utf8' });
    if (present.status !== 0) {
      const fetch = spawnSync('git', ['-C', src, 'fetch', '--depth', '1', '--', 'origin', lockedCommit], { encoding: 'utf8' });
      if (fetch.status !== 0) fail(`locked commit ${lockedCommit} is unavailable for ${plugin.name}: ${(fetch.stderr || '').trim().slice(-400)}`);
    }
    const checkout = spawnSync('git', ['-C', src, 'checkout', '--detach', lockedCommit], { encoding: 'utf8' });
    if (checkout.status !== 0) fail(`could not check out locked ${plugin.name}: ${(checkout.stderr || '').trim().slice(-400)}`);
  } else if (fs.existsSync(path.join(src, '.git'))) {
    say(`refreshing ${plugin.name} source (${plugin.ref})`);
    const f = spawnSync('git', ['-C', src, 'fetch', '--depth', '1', '--', 'origin', plugin.ref], { encoding: 'utf8' });
    if (f.status !== 0) fail(`could not fetch ${plugin.name}: ${(f.stderr || '').trim().slice(-400)}`);
    const reset = spawnSync('git', ['-C', src, 'reset', '--hard', 'FETCH_HEAD'], { encoding: 'utf8' });
    if (reset.status !== 0) fail(`could not update ${plugin.name}: ${(reset.stderr || '').trim().slice(-400)}`);
  } else {
    fs.mkdirSync(path.dirname(src), { recursive: true });
    say(`fetching ${plugin.name} from ${plugin.repo} (${plugin.ref})`);
    const clone = spawnSync('git', ['clone', '--depth', '1', '--branch', plugin.ref, '--', plugin.repo, src],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (clone.status !== 0) fail(`could not fetch ${plugin.name}: ${(clone.stderr || '').trim().slice(-400)}`);
  }

  const from = path.join(src, plugin.path || '');
  if (!fs.existsSync(from)) fail(`plugin path missing in ${plugin.name}: ${plugin.path || '.'}`);
  // A symlink inside the cloned repository must not make the plugin path (and
  // with it the copy and the sanitize removals below) point outside the clone.
  if (!isWithin(fs.realpathSync(src), fs.realpathSync(from)) || !fs.statSync(from).isDirectory()) {
    fail(`plugin ${plugin.name}: path ${plugin.path || '.'} resolves outside its repository or is not a directory`);
  }
  if (!simpleName(plugin.name)) fail(`plugin name ${JSON.stringify(plugin.name)} must be a simple name`);
  const stage = assertNoSymlinkBelow(pluginStageRoot(), path.join(pluginStageRoot(), plugin.name), `plugin ${plugin.name} stage`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stage), { recursive: true });
  fs.cpSync(fs.realpathSync(from), stage, { recursive: true, verbatimSymlinks: true });
  // APM treats a root hooks.json as a hook primitive and rejects plugin-native
  // event names. The package's mod assets stay under .apm/skills/.../assets.
  for (const rel of plugin.sanitize || []) {
    if (!containedRelative(rel)) fail(`plugin ${plugin.name}: sanitize entry ${JSON.stringify(rel)} must be a relative path`);
    fs.rmSync(assertNoSymlinkBelow(stage, path.join(stage, rel), `plugin ${plugin.name} sanitize`), { recursive: true, force: true });
  }
  return stage;
}

function backupSkill(name, nextSkillFile, expectedText = null) {
  const dir = skillDir(name);
  if (!fs.existsSync(dir)) return;
  let differs = true;
  const expected = expectedText ?? (nextSkillFile && fs.existsSync(nextSkillFile) ? fs.readFileSync(nextSkillFile, 'utf8') : null);
  if (expected !== null) {
    const a = path.join(dir, 'SKILL.md');
    differs = !fs.existsSync(a) || fs.readFileSync(a, 'utf8') !== expected;
  }
  if (!differs) return;
  const dest = backupDestination(`${name}-before-apm`);
  fs.cpSync(dir, dest, { recursive: true, verbatimSymlinks: true });
  note(`backup: ${dest}`);
}

function removeStaleStagedDeps(stage) {
  const file = path.join(os.homedir(), '.apm', 'apm.yml');
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = /^    - (.+)$/.exec(line);
    if (!m || !path.isAbsolute(m[1]) || m[1] === stage) continue;
    if (!m[1].startsWith(pluginStageRoot()) && !m[1].startsWith(os.tmpdir()) &&
        !m[1].startsWith('/private/tmp/') && !m[1].startsWith('/tmp/')) continue;
    note(`removing stale local APM entry: ${path.basename(m[1])}`);
    runApm(['uninstall', m[1], '-g', '--trust-lockfile']);
  }
}

function syncAskPayoAlias(plugin) {
  const from = skillDir(plugin.aliasOf);
  if (!fs.existsSync(path.join(from, 'SKILL.md'))) {
    fail(`APM installed no '${plugin.aliasOf}' skill; cannot create ${plugin.name}`);
  }
  const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let text = fs.readFileSync(path.join(from, 'SKILL.md'), 'utf8')
    .replace(new RegExp(`^name:[ \\t]*${escapeRe(plugin.aliasOf)}[ \\t]*$`, 'm'), `name: ${plugin.name}`)
    .replace(new RegExp(`^# ${escapeRe(plugin.aliasOf)}[ \\t]*$`, 'm'), `# ${plugin.name}`);
  const dest = skillDir(plugin.name);
  backupSkill(plugin.name, null, text);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(fs.realpathSync(from), dest, { recursive: true, verbatimSymlinks: true });
  writeFileAtomic(path.join(dest, 'SKILL.md'), text);
  note(`${plugin.name}: deployed as an APM-backed alias of ${plugin.aliasOf}`);
}

/** Resolutions already staged by an earlier invocation; never fetches or writes. */
function stagedPluginResolutions(ws) {
  const out = {};
  let config;
  try { config = pluginConfig(ws); } catch { return out; }
  for (const plugin of config.plugins || []) {
    if (plugin.kind !== 'git-subdir') continue;
    const source = pluginSourceDir(plugin);
    const stage = path.join(pluginStageRoot(), plugin.name);
    if (!fs.existsSync(path.join(source, '.git')) || !fs.existsSync(stage)) continue;
    try { out[plugin.name] = { commit: repositoryHead(source), dir: stage }; } catch { /* collection reports it unstaged */ }
  }
  return out;
}

function ensureTrustPluginPreparation(ws, opts = invocationOptions) {
  if (opts.noPlugins || preparedPluginSurfaces.has(path.resolve(ws))) return;
  const config = pluginConfig(ws);
  if (!(config.plugins || []).some((plugin) => plugin.kind === 'git-subdir')) return;
  const lock = fs.existsSync(domainLockFile(ws)) ? readDomainLock(ws, false) : null;
  preparePlugins({ ws, lock });
}

/** Fetch/stage executable plugin content, without APM or Claude writes. */
function preparePlugins(opts = {}) {
  const ws = opts.ws || opts.workspacePath || workspaceDir();
  const config = pluginConfig(ws);
  const prepared = { ws, config, resolutions: {}, trustResolutions: {}, stages: {} };
  for (const plugin of config.plugins || []) {
    if (plugin.kind === 'git-subdir') {
      const locked = opts.lock?.packages?.find((item) => item.name === `profile:${plugin.name}` && item.source === 'git');
      if (locked && (locked.repository !== plugin.repo || locked.ref !== plugin.ref || locked.path !== (plugin.path || ''))) {
        fail(`locked source for ${plugin.name} does not match the profile declaration`);
      }
      const stage = stageGitPlugin(plugin, locked?.commit || null);
      const commit = repositoryHead(pluginSourceDir(plugin));
      prepared.stages[plugin.name] = stage;
      prepared.resolutions[`profile:${plugin.name}`] = { commit };
      prepared.trustResolutions[plugin.name] = { commit, dir: stage };
    } else if (plugin.kind === 'apm') {
      prepared.resolutions[`profile:${plugin.name}`] = { version: packageVersion(plugin.package) };
    }
  }
  preparedPluginSurfaces.set(path.resolve(ws), prepared.trustResolutions);
  return prepared;
}

/** Install an already prepared surface; the trust re-check precedes all APM/Claude writes. */
function executePreparedPlugins(prepared, opts = {}) {
  const { ws, config, resolutions, stages } = prepared;
  const cfgPlugins = config.plugins || [];
  if (!cfgPlugins.length) { note('no mandatory plugins configured'); return resolutions; }
  assertWorkspaceStillTrusted(ws, opts);
  if (!haveCmd('apm')) fail('apm CLI not found; install APM before syncing mandatory plugins');
  fs.mkdirSync(claudeSkillsDir(), { recursive: true });
  ensureMarketplace(config);

  for (const plugin of cfgPlugins) {
    say(`plugin ${plugin.name} (mandatory)`);
    if (plugin.kind === 'git-subdir') {
      const stage = stages[plugin.name];
      backupSkill(plugin.name, path.join(stage, '.apm', 'skills', plugin.name, 'SKILL.md'));
      removeStaleStagedDeps(stage);
      const r = runApm(['install', stage, '-g', '-t', 'claude', '--force'], { stdio: 'inherit' });
      if (r.status !== 0) fail(`APM install failed for ${plugin.name}`);
      const deployed = path.join(claudeSkillsDir(), plugin.name, 'SKILL.md');
      if (!fs.existsSync(deployed)) fail(`APM reported success but ${plugin.name} is not deployed`);
      note(`${plugin.name}: installed at ${path.dirname(deployed)}`);
    } else if (plugin.kind === 'apm') {
      const r = runApm(['install', plugin.package, '-g', '-t', 'claude'], { stdio: 'inherit' });
      if (r.status !== 0) fail(`APM install failed for ${plugin.package}`);
      if (plugin.aliasOf) syncAskPayoAlias(plugin);
    }
  }
  return resolutions;
}

function syncPlugins(opts = {}) {
  return executePreparedPlugins(opts.prepared || preparePlugins(opts), opts);
}

function profilePackageProblems(dir) {
  const problems = [];
  const file = path.join(dir, 'gojo.json');
  if (!fs.existsSync(file)) return [`missing ${file}`];
  const manifest = readJson(file, null);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['gojo.json must contain a JSON object'];
  if (manifest.schemaVersion !== 1) problems.push('gojo.json schemaVersion must be 1');
  if (!/^[A-Za-z0-9._-]+$/.test(manifest.name || '')) problems.push('gojo.json name must be a simple name');
  if (manifest.version !== undefined && (typeof manifest.version !== 'string' || !manifest.version.trim())) problems.push('version must be a non-empty string');
  if (manifest.checks !== undefined) {
    if (!Array.isArray(manifest.checks)) problems.push('checks must be an array');
    else manifest.checks.forEach((c, i) => {
      if (!c || typeof c.name !== 'string' || !Array.isArray(c.command) || !c.command.length || !c.command.every((x) => typeof x === 'string')) {
        problems.push(`checks[${i}] needs a name and a non-empty command array`);
      }
    });
  }
  if (manifest.sync !== undefined) {
    if (!manifest.sync || typeof manifest.sync !== 'object' || Array.isArray(manifest.sync)) problems.push('sync must be an object');
    else for (const [key, value] of Object.entries(manifest.sync)) {
      if (!['plugins', 'mcp'].includes(key)) problems.push(`unsupported sync setting '${key}'`);
      else if (typeof value !== 'boolean') problems.push(`sync.${key} must be boolean`);
    }
  }
  const plugins = path.join(dir, 'plugins.json');
  if (fs.existsSync(plugins)) {
    const doc = readJson(plugins, null);
    if (!doc || !Array.isArray(doc.plugins)) problems.push('plugins.json must contain a plugins array');
  }
  problems.push(...bundleSourceProblems(manifest.bundleSources, 'gojo.json bundleSources'));
  const catalog = path.join(dir, 'mcp-catalog.json');
  if (fs.existsSync(catalog) && !readJson(catalog, null)) problems.push('mcp-catalog.json must contain a JSON object');
  if (fs.existsSync(path.join(dir, 'mcp', '.env'))) problems.push('mcp/.env is runtime credential state and must not be packaged');
  return problems;
}

function cmdProfile(opts) {
  const sub = opts.positionals[0] || 'list';
  const ws = workspaceDir();
  if (sub === 'list') {
    const rows = profileRows();
    say(`profiles (${rows.length})`);
    for (const row of rows) note(`${row.name.padEnd(26)} ${row.kind.padEnd(9)} ${row.dir}`);
    if (rawDomain(ws)) note(`selected: ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
    return;
  }
  if (sub === 'validate') {
    const arg = opts.positionals[1];
    let dir = activeProfileDir(ws);
    if (arg) {
      const candidate = path.resolve(arg);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) dir = candidate;
      else dir = namedProfile(ws, arg)?.dir || fail(`unknown profile '${arg}'`);
    }
    const problems = profilePackageProblems(dir);
    for (const problem of problems) note(`FAIL ${problem}`);
    if (problems.length) { process.exitCode = 1; return; }
    note(`ok   ${dir}`);
    return;
  }
  if (sub === 'use') {
    const name = opts.positionals[1];
    if (!name) fail('usage: gojo profile use <name>');
    selectDomainProfile(ws, name);
    note(`selected ${name} in ${domainFile(ws)}; run gojo sync --update-lock`);
    return;
  }
  if (sub === 'create') {
    const name = opts.positionals[1];
    if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) fail('usage: gojo profile create <name> [--from base] [--path DIR|--in-domain]');
    const from = opts.from || 'base';
    const source = namedProfile(ws, from) || fail(`source profile '${from}' was not found`);
    const sourceProblems = profilePackageProblems(source.dir);
    if (sourceProblems.length) fail(`source profile '${from}' is invalid: ${sourceProblems.join('; ')}`);
    if (opts.inDomain && opts.path) fail('--in-domain and --path are mutually exclusive');
    if (opts.inDomain && !rawDomain(ws)) fail(`no domain.json in ${ws}`);
    const dest = opts.inDomain ? workspaceProfileDir(ws, name) : opts.path ? path.resolve(opts.path) : homeProfileDir(name);
    if (fs.existsSync(dest) && fs.readdirSync(dest).length) fail(`profile destination is not empty: ${dest}`);
    copyProfileContents(source.dir, dest);
    const manifest = readJsonStrict(path.join(dest, 'gojo.json'), {});
    manifest.name = name;
    manifest.description = `${name} gojo profile`;
    manifest.version = '0.1.0';
    writeJson(path.join(dest, 'gojo.json'), manifest, false);
    const problems = profilePackageProblems(dest);
    if (problems.length) fail(`created profile is invalid: ${problems.join('; ')}`);
    if (opts.inDomain) {
      updateDomain(ws, (domain) => {
        domain.profile = name;
        return domain;
      });
      note(`domain profile: ${name} from ${path.relative(ws, dest)} (run gojo sync --update-lock); switch with gojo profile use <name>`);
    }
    note(`created ${name} (${from}) at ${dest}`);
    return;
  }
  return fail(`unknown profile subcommand: ${sub} (list|create|validate|use)`);
}

function cmdWorkspaces(opts) {
  const sub = opts.positionals[0] || 'list';
  const settings = readGojoSettings();
  if (sub === 'list') {
    const entries = workspaceEntries(settings);
    say(`workspaces (${entries.length})`);
    const active = workspaceDir();
    for (const entry of entries) {
      const domain = rawDomain(entry.path);
      const marker = path.resolve(active) === path.resolve(entry.path) ? '*' : ' ';
      const team = domain?.teamName || entry.teamName || '-';
      const missing = domain ? '' : '  (missing domain.json)';
      const current = settings.workspace && path.resolve(settings.workspace) === path.resolve(entry.path) ? '  [default]' : '';
      note(`${marker} ${entry.name.padEnd(20)} ${team.padEnd(20)} ${entry.path}${current}${missing}`);
    }
    if (!entries.length) note('none registered; gojo new [name] creates and registers one');
    note(`registry: ${gojoSettingsFile()}`);
    if (process.env.GOJO_WORKSPACE) note(`override: GOJO_WORKSPACE=${process.env.GOJO_WORKSPACE} (environment)`);
    else if (readEnv().GOJO_WORKSPACE) note(`override: GOJO_WORKSPACE=${readEnv().GOJO_WORKSPACE} (${ENV_FILE}; applies only outside any workspace)`);
    const effective = resolveWorkspace();
    note(`effective: ${workspaceLabel(effective.dir)} (${sourceLabel(effective)})`);
    return;
  }
  try {
    if (sub === 'use' || sub === 'switch') {
      const selector = opts.positionals[1];
      if (!selector) fail('usage: gojo workspaces use <name|path>');
      const entry = findWorkspace(settings, selector);
      if (!entry) fail(`unknown workspace '${selector}'; run gojo workspaces list`);
      if (!rawDomain(entry.path)) fail(`${entry.path} has no domain.json; register another path or restore the workspace`);
      updateGojoSettings((current) => activateWorkspace(current, selector));
      say(`active workspace: ${entry.name}`);
      note(`team: ${rawDomain(entry.path)?.teamName || '(not set)'}`);
      note(`path: ${entry.path}`);
      warnWorkspaceOverride(entry.path);
      const cwd = currentDirectory();
      const inside = cwd ? workspaceContaining(cwd, workspaceEntries(settings)) : null;
      if (inside && path.resolve(inside.path) !== path.resolve(entry.path)) {
        note(`note: this directory is in ${inside.name || path.basename(inside.path)}, so commands run here still use ${inside.name || path.basename(inside.path)}`);
      }
      return;
    }
    if (sub === 'add' || sub === 'register') {
      const name = opts.positionals[1];
      const dir = opts.positionals[2];
      if (!name || !dir) fail('usage: gojo workspaces add <name> <path>');
      const resolved = path.resolve(dir);
      const domain = rawDomain(resolved);
      if (!domain) fail(`${resolved} has no domain.json; only existing workspaces can be registered`);
      updateGojoSettings((current) => registerWorkspace(current, { name, directory: resolved, teamName: domain.teamName }, { activate: false }));
      note(`registered ${name}: ${resolved} (files unchanged)`);
      note(`switch with: gojo workspaces use ${name}`);
      return;
    }
    if (sub === 'remove' || sub === 'forget') {
      const selector = opts.positionals[1];
      if (!selector) fail('usage: gojo workspaces remove <name|path>');
      const entry = findWorkspace(settings, selector);
      updateGojoSettings((current) => removeWorkspace(current, selector));
      note(`forgot ${entry.name}: ${entry.path} (files were not deleted)`);
      return;
    }
    fail('usage: gojo workspaces [list] | use <name|path> | add <name> <path> | remove <name|path>');
  } catch (e) { fail(e.message); }
}

function cmdSettings(opts) {
  const sub = opts.positionals[0] || 'show';
  if (sub === 'show') {
    const settings = readGojoSettings();
    say(`settings: ${gojoSettingsFile()}`);
    note(`defaultProfile: ${settings.defaultProfile || '(not set)'}`);
    note('defaultProfile is used only when scaffolding a new domain');
    const active = resolveWorkspace();
    note(`workspace: ${settings.workspace || '(not set)'}  (active: ${active.dir})`);
    note(`active: ${active.dir} (${sourceLabel(active)})`);
    note(`workspaces: ${workspaceEntries(settings).length} registered (gojo workspaces list)`);
    note(`username: ${settings.username || `(detected: ${currentUsername()})`}  (branch <user>/${platformName()})`);
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'workspace') {
    const dir = opts.positionals[2];
    if (!dir) fail('usage: gojo settings set workspace <path>');
    setDefaultWorkspace(path.resolve(dir), { name: path.basename(path.resolve(dir)) });
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'username') {
    const name = opts.positionals[2];
    if (!name) fail('usage: gojo settings set username <name>');
    const username = rememberUsername(name);
    note(`username=${username} (${gojoSettingsFile()}); branches will use ${username}/${platformName()}`);
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'defaultProfile') {
    const name = opts.positionals[2];
    if (!name) fail('usage: gojo settings set defaultProfile <name>');
    setDefaultProfile(name);
    note(`defaultProfile=${name} (${gojoSettingsFile()})`);
    return;
  }
  return fail('usage: gojo settings [show] | gojo settings set defaultProfile <name> | gojo settings set username <name> | gojo settings set workspace <path>');
}

async function cmdTrust(opts) {
  if (opts.show && opts.revoke) fail('gojo trust --show and --revoke are mutually exclusive');
  const ws = opts.workspacePath || workspaceDir();
  if (opts.revoke) {
    const result = revokeTrust({ stateDir: stateDir(), workspace: path.resolve(ws) });
    if (opts.json) process.stdout.write(`${JSON.stringify(revokeDocument(result.workspace, result.revoked), null, 2)}\n`);
    else process.stdout.write(`${result.revoked ? revokedMessage(result.workspace) : notRecordedMessage(result.workspace)}\n`);
    return;
  }
  if (!rawDomain(ws)) fail(`no domain.json in ${ws}; select a workspace first`);
  if (!opts.show) ensureTrustPluginPreparation(ws, opts);
  const surface = collectTrustSurface(trustContext(ws, opts));
  const store = readTrust({ stateDir: stateDir() });
  const comparison = compareTrust(surface, store);
  if (opts.show) {
    if (opts.json) process.stdout.write(`${JSON.stringify(showDocument(surface, comparison), null, 2)}\n`);
    else for (const line of describe(surface, comparison)) process.stdout.write(`${line}\n`);
    return;
  }
  if (!surface.resolvable) throw new TrustError(unknownMessage(surface.workspace, surface.reasons.join('; ')), 'unknown');
  // Bare `gojo trust` is the one operation allowed to replace a corrupt store.
  // Show the problem first; recordTrust moves the old file aside, never follows it.
  if (store.corrupt) warn(store.corrupt);
  if (canPrompt({ json: Boolean(opts.json) })) for (const line of describe(surface, comparison)) process.stderr.write(`${line}\n`);
  recordTrust({ stateDir: stateDir(), surface, trustedBy: 'command', cliVersion: VERSION, replaceCorrupt: true });
  if (opts.json) process.stdout.write(`${JSON.stringify(recordDocument(surface.workspace, surface.digest), null, 2)}\n`);
  else process.stdout.write(`${recordedMessage(surface.workspace, surface.digest)}\n`);
}

async function cmdPlugins(opts) {
  const sub = opts.positionals[0] || 'status';
  const plugins = pluginConfig().plugins || [];
  if (sub === 'status' || sub === 'list') {
    say(`mandatory plugins (${plugins.length})`);
    for (const p of plugins) {
      const dir = path.join(claudeSkillsDir(), p.name);
      note(`${fs.existsSync(path.join(dir, 'SKILL.md')) ? 'ok  ' : '--  '}${p.name.padEnd(26)} ${dir}`);
    }
    note(`claude config: ${claudeConfigDir()}`);
    return;
  }
  if (sub === 'sync') {
    const ws = workspaceDir();
    let lock = null;
    if (rawDomain(ws)) {
      const domain = loadDomain(ws);
      lock = readDomainLock(ws, false);
      if (lock) {
        const problems = lockIdentityProblems(ws, domain, lock);
        if (problems.length) fail(`domain lock is stale:\n  - ${problems.join('\n  - ')}`);
      }
    }
    const prepared = preparePlugins({ ws, lock });
    await gateWorkspaceTrust(ws, opts);
    return syncPlugins({ ws, prepared });
  }
  return fail(`unknown plugins subcommand: ${sub} (status|sync)`);
}

/** gojo wiki|artifacts [show|set <url> [--ref R]|unset] */
async function cmdWikiOrArtifacts(kind, opts) {
  const ws = opts.workspacePath || workspaceDir();
  const [sub = 'show', url] = opts.positionals;
  if (sub === 'show') {
    const domain = loadDomain(ws);
    const entry = domain[kind];
    say(`${kind}: ${entry.path}/`);
    if (entry.repo) {
      note(`repository: ${maskGitUrl(entry.repo)}${entry.ref ? ` (ref ${entry.ref})` : ''}`);
      note(kind === 'wiki' ? 'cloned and locked like a declared repository' : kind === 'tasks'
        ? 'Git submodule of the workspace; works on your user branch, default branch is the team branch'
        : 'Git submodule of the workspace; gojo publish records its commit');
    } else if (kind === 'wiki') {
      note('folder tracked by the workspace repository (Markdown only)');
    } else {
      warn(sharedUntrackedText(kind, entry.path));
    }
    return;
  }
  if (sub === 'set') {
    if (!url) fail(`usage: gojo ${kind} set <git-url> [--ref BRANCH]`);
    assertGitSource(url, kind);
    if (opts.ref) { const p = gitRefProblem(opts.ref); if (p) fail(`--ref ${p}`); }
    // A folder with files will be adopted into the clone by the next sync: prove the
    // repository is usable now, before domain.json changes.
    const local = loadDomain(ws)[kind];
    const localDest = safeDomainPath(ws, local.path, `${kind}.path`);
    const adopting = isAdoptableFolder(localDest);
    const heads = adopting ? probeAdoptionRemote(url, opts.ref, local.path, kind) : null;
    // A wiki repository keeps its pages on a `wiki` branch; artifacts use the remote default.
    let ref = opts.ref;
    if (kind === 'wiki') {
      if (!opts.ref && heads?.has('wiki')) { note('wiki: using branch wiki'); ref = 'wiki'; }
      else ref = await resolveRemoteRef(url, opts.ref, ['wiki'], 'wiki');
    }
    updateDomain(ws, (doc) => {
      const current = doc[kind] && typeof doc[kind] === 'object' ? doc[kind] : {};
      const next = { ...current, path: current.path || kind, repo: url };
      if (ref) next.ref = ref;
      if (kind === 'wiki' && Array.isArray(doc.repositories?.wiki)) {
        // Fold a single list-style declaration into the top-level object.
        const listed = doc.repositories.wiki;
        if (listed.length > 1) fail('domain.json declares more than one wiki; keep one');
        if (listed.length && !current.path) next.path = normalizeRepo(listed[0]).path || 'wiki';
        delete doc.repositories.wiki;
      }
      doc[kind] = next;
      return doc;
    });
    say(`${kind} repository set to ${maskGitUrl(url)}`);
    if (adopting) {
      warn(`${local.path}/ has ${countLocalFiles(localDest)} local file(s); gojo sync will clone ${maskGitUrl(url)} beside it, move them in as uncommitted changes (files already on the remote win; clashes are kept as <name>.local) and register the submodule`);
    }
    note('next: gojo sync --update-lock');
    return;
  }
  if (sub === 'unset') {
    updateDomain(ws, (doc) => {
      if (!doc[kind]?.repo) return null;
      const { repo, ref, ...rest } = doc[kind];
      doc[kind] = { ...rest, path: rest.path || kind };
      return doc;
    });
    say(`${kind} repository removed from domain.json; the local folder was left in place`);
    if (kind !== 'wiki') warn(sharedUntrackedText(kind, loadDomain(ws)[kind].path));
    note('next: gojo sync --update-lock');
    return;
  }
  fail(`unknown ${kind} subcommand: ${sub} (show|set|unset)`);
}

// ── gojo task ───────────────────────────────────────────────────────────────

const TASK_STATE_COMMANDS = { init: 'initialized', start: 'working', block: 'blocked', unblock: 'working', done: 'completed', drop: 'dropped' };

function taskContext(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws) ? loadDomain(ws) : null;
  const roots = {
    user: path.join(workspaceHome(), 'tasks'),
    mine: domain ? path.join(ws, '.gojo', 'tasks', 'mine') : null,
    workspace: domain ? path.join(ws, '.gojo', 'tasks', 'workspace') : null,
    repo: domain ? safeDomainPath(ws, domain.tasks.path, 'tasks.path') : null,
  };
  const username = workspaceIdentity(domain || {}, { username: usernameOverride(opts) }).username;
  const lockFile = path.join(stateDir(), 'locks', `tasks-${crypto.createHash('sha256').update(`${ws}\0${roots.user}`).digest('hex').slice(0, 16)}`);
  return { ws, domain, roots, username, lockFile };
}

/** One entry per repository of the task: where its worktree is and what state it is in. */
function taskWorktreeStatus(ctx, task) {
  if (!ctx.domain) return [];
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  return (task.repos || []).map((ref) => {
    const [group, repo] = ref.split('/');
    const source = worktreeSource(ctx.ws, ctx.domain, group, repo);
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    const exists = fs.existsSync(path.join(dest, '.git'));
    return {
      repo: ref, path: path.relative(ctx.ws, dest), exists,
      branch: exists ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: exists ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      unpushed: exists ? Number(gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) || 0) : null,
    };
  });
}

/** `gojo task start --worktrees`: one worktree per repository, all on the same branch (the task id by default). */
function startTaskWorktrees(ctx, T, task, opts) {
  if (!ctx.domain) throw new UserError('worktrees need a workspace');
  const added = (opts.repoFlags || []).map(T.assertRepoRef);
  const repos = [...new Set([...(task.repos || []), ...added])];
  if (!repos.length) throw new UserError('this task names no repositories; pass --repo group/repo (repeatable)');
  if (task.scope === 'repo' && repos.length > 1) throw new UserError('a repo task names exactly one repository');
  for (const ref of repos) {
    if (!declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${ref}`)) throw new UserError(`${ref} is not a repository declared in domain.json`);
  }
  const branch = opts.branch || task.branch || task.id;
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const topLevel = topLevelRepos(ctx.ws, ctx.domain);
  const lines = [];
  for (const ref of repos) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (fs.existsSync(dest)) { note(`${ref}: worktree already exists (${path.relative(ctx.ws, dest)})`); continue; }
    const result = createTaskWorktree(ctx.ws, ctx.domain, policy, topLevel, group, repo, branch, { base: opts.base, lockedBase: opts.lockedBase });
    note(`${ref}: ${result.destination} (branch ${branch}, base ${result.baseRef})`);
    lines.push(`- ${ref}: ${path.relative(ctx.ws, result.destination)} (branch ${branch}, base ${result.baseRef})`);
  }
  let body = String(task.body || '').replace(/\s+$/, '');
  if (lines.length) {
    if (!/^## Worktrees\s*$/m.test(body)) body += `${body ? '\n\n' : ''}## Worktrees`;
    body += `\n${lines.join('\n')}\n`;
  } else body = task.body;
  return { ...task, repos, branch, body, updated: new Date().toISOString() };
}

/** `gojo task done --cleanup`: remove the task's clean, pushed worktrees; report what had to stay. */
function cleanupTaskWorktrees(ctx, task) {
  const policy = loadWorktreePolicy(ctx.ws, activeProfileDir(ctx.ws));
  const branch = task.branch || task.id;
  for (const ref of task.repos || []) {
    const [group, repo] = ref.split('/');
    const dest = worktreeDestination(ctx.ws, ctx.domain, group, repo, branch, taskDirectoryName(branch, policy));
    if (!fs.existsSync(dest)) continue;
    try {
      const r = softly(() => removeTaskWorktree(worktreeSource(ctx.ws, ctx.domain, group, repo), dest));
      note(`removed worktree ${ref} (${path.relative(ctx.ws, r.destination)})${r.branchDeleted ? '' : '; branch kept'}`);
    } catch (e) { warn(`kept worktree ${ref}: ${e.message}`); }
  }
}

function taskLine(t) {
  return `${t.id} ${t.state.padEnd(12)} ${t.scope.padEnd(9)} ${(t.assignee || '-').padEnd(10)} ${(t.repos || []).join(',') || '-'}  ${t.title}${t.sharedAs ? `  (shared as ${t.sharedAs})` : ''}`;
}

function tasksRepoDir(ctx) {
  const entry = ctx.domain?.tasks;
  if (!entry?.repo) fail('no tasks repository is configured; run gojo task repo set <git-url>');
  const dir = ctx.roots.repo;
  if (!fs.existsSync(path.join(dir, '.git'))) fail(`${dir} is not cloned; run gojo sync`);
  return dir;
}

function tasksGit(dir, args, label) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.stdout || '').trim().slice(-400))}`);
  return (r.stdout || '').trim();
}

async function cmdTask(opts) {
  const [sub = 'list', ...args] = opts.positionals;
  if (sub === 'repo') { opts.positionals = args; return cmdWikiOrArtifacts('tasks', opts); }
  const T = await import('./src/tasks.mjs');
  const ctx = taskContext(opts);
  const guard = (fn) => { try { return fn(); } catch (e) { return fail(e.message); } };
  const locked = (fn) => withFileLock(ctx.lockFile, fn);
  const load = () => {
    const { tasks, problems } = T.loadTasks(ctx.roots);
    for (const problem of problems) warn(`skipped unreadable task ${problem}`);
    return tasks;
  };

  if (sub === 'add') {
    const title = args.join(' ').trim();
    if (!title) fail('usage: gojo task add <title> [--scope S] [--repo group/repo] [--parent ID]');
    return locked(() => guard(() => {
      const tasks = load();
      const scope = T.normalizeScope(opts.scope || (ctx.domain ? 'mine' : 'user'));
      const repos = (opts.repoFlags || []).map(T.assertRepoRef);
      if (scope === 'repo') {
        if (repos.length !== 1) throw new UserError('a repo task names exactly one repository (--repo group/repo)');
        const declared = declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${repos[0]}`);
        if (!declared) throw new UserError(`${repos[0]} is not a repository declared in domain.json`);
      }
      const parentTask = opts.parent ? T.resolveTask(tasks, opts.parent) : null;
      const parent = parentTask?.id;
      if (parentTask && ['workspace', 'repo'].includes(scope) && ['mine', 'user'].includes(parentTask.scope)) {
        warn(`parent ${parentTask.id} is a ${parentTask.scope} task and is not published with this ${scope} task`);
      }
      const now = new Date().toISOString();
      const task = {
        id: T.newTaskId(new Set(tasks.map((t) => t.id))), title, scope, state: 'in-discovery', parent, assignee: ctx.username,
        repos, created: now, updated: now, source: 'local', body: opts.body || '',
        history: [{ state: 'in-discovery', at: now, by: ctx.username }],
      };
      T.writeTask(ctx.roots, task);
      say(`created ${task.id} (${scope}, in-discovery): ${title}`);
    }));
  }

  if (sub === 'list') {
    return guard(() => {
      const scope = opts.scope ? T.normalizeScope(opts.scope) : null;
      if (opts.state) T.assertState(opts.state);
      if (opts.repoFlags?.length) T.assertRepoRef(opts.repoFlags[0]);
      const shown = T.filterTasks(load(), { assignee: opts.all ? null : ctx.username, scope, repo: opts.repoFlags?.[0] || null, state: opts.state || null })
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
      if (opts.json) { process.stdout.write(`${JSON.stringify(shown.map(({ file, ...t }) => t), null, 2)}\n`); return; }
      if (!shown.length) { note(opts.all ? 'no tasks' : `no tasks assigned to ${ctx.username} (--all shows everyone's)`); return; }
      for (const line of opts.tree ? T.treeLines(shown, taskLine) : shown.map(taskLine)) process.stdout.write(`${line}\n`);
    });
  }

  if (sub === 'show') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task show <id>'));
      process.stdout.write(`${fs.readFileSync(task.file, 'utf8')}`);
      if (task.sharedAs) note(`shared as ${task.sharedAs}; the workspace copy is the live task`);
      note(`file: ${task.file}`);
    });
  }

  if (sub in TASK_STATE_COMMANDS || sub === 'move') {
    const ref = args[0] || fail(`usage: gojo task ${sub} <id>${sub === 'move' ? ' <state>' : ''}`);
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      const to = sub === 'move' ? T.assertState(args[1] || fail('usage: gojo task move <id> <state>')) : TASK_STATE_COMMANDS[sub];
      if (sub === 'start' && task.state === 'blocked') throw new UserError('this task is blocked; use gojo task unblock');
      if (sub === 'unblock' && task.state !== 'blocked') throw new UserError(`only a blocked task can be unblocked (this one is ${task.state})`);
      const wantTrees = sub === 'start' && Boolean(opts.worktrees || opts.repoFlags?.length);
      // `start --worktrees` on a task that already works only adds the missing worktrees.
      const resume = wantTrees && task.state === 'working';
      let next = resume ? { ...task } : T.applyTransition(task, to, { by: ctx.username, reason: opts.reason, tasks });
      if (wantTrees) next = startTaskWorktrees(ctx, T, next, opts);
      T.writeTask(ctx.roots, next);
      if (!resume) say(`${task.id}: ${task.state} -> ${to}`);
      if (sub === 'done' && opts.cleanup) cleanupTaskWorktrees(ctx, next);
      const open = to === 'dropped' ? T.openChildren(task, tasks) : [];
      if (open.length) warn(`${open.length} child task(s) stay open: ${open.map((t) => t.id).join(', ')}`);
    }));
  }

  if (sub === 'note') {
    const [ref, ...words] = args;
    const text = words.join(' ').trim();
    if (!ref || !text) fail('usage: gojo task note <id> <text>');
    return locked(() => guard(() => {
      const task = T.resolveTask(load(), ref);
      const body = String(task.body || '').replace(/\s+$/, '');
      const heading = /^## Notes\s*$/m.test(body) ? '' : `${body ? '\n\n' : ''}## Notes\n`;
      const entry = `- ${new Date().toISOString().slice(0, 10)} ${ctx.username}: ${text.replace(/\s*\n\s*/g, ' ')}`;
      T.writeTask(ctx.roots, { ...task, body: `${body}${heading}${heading ? '' : '\n'}${entry}\n`, updated: new Date().toISOString() });
      note(`noted on ${task.id}`);
    }));
  }

  if (sub === 'status') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task status <id> [--json]'));
      const info = taskWorktreeStatus(ctx, task);
      if (opts.json) { const { file, body, ...rest } = task; process.stdout.write(`${JSON.stringify({ ...rest, branch: task.branch || task.id, worktrees: info }, null, 2)}\n`); return; }
      say(`${task.id} ${task.state} (${task.scope}): ${task.title}`);
      if (!info.length) note('no repositories on this task (gojo task start <id> --repo group/repo)');
      for (const w of info) {
        note(`${w.repo.padEnd(32)} ${w.exists ? `${w.branch || '(detached)'}${w.dirty ? '  uncommitted changes' : ''}${w.unpushed ? `  ${w.unpushed} unpushed` : ''}  ${w.path}` : 'no worktree yet'}`);
      }
    });
  }

  if (sub === 'share') {
    const ref = args[0] || fail('usage: gojo task share <id>');
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      if (task.state === 'dropped') throw new UserError('cannot share a dropped task');
      if (task.scope !== 'mine') throw new UserError(`only a user+workspace (mine) task can be shared; ${task.id} is ${task.scope}`);
      if (task.sharedAs) throw new UserError(`${task.id} was already shared as ${task.sharedAs}`);
      const now = new Date().toISOString();
      const copy = {
        ...task, id: T.newTaskId(new Set(tasks.map((t) => t.id))), scope: 'workspace', created: now, updated: now,
        parent: tasks.some((t) => t.id === task.parent && t.scope === 'workspace') ? task.parent : undefined,
        sharedAs: undefined, history: [...(task.history || []), { state: task.state, at: now, by: ctx.username }],
      };
      if (task.parent && !copy.parent) {
        warn(`parent ${task.parent} is not in the workspace tier; the shared copy has no parent (share the parent first, then link it)`);
      }
      T.writeTask(ctx.roots, copy);
      T.writeTask(ctx.roots, { ...task, sharedAs: copy.id, updated: now });
      say(`shared ${task.id} as ${copy.id} in the workspace tier (commit it on the team branch)`);
      note(`${task.id} stays as your private record and now points at ${copy.id}; work on ${copy.id}`);
    }));
  }

  if (sub === 'save' || sub === 'land') {
    return locked(() => {
      const dir = tasksRepoDir(ctx);
      const branch = tasksGit(dir, ['symbolic-ref', '-q', '--short', 'HEAD'], 'tasks repository is on a detached HEAD');
      if (branch !== ctx.username) fail(`the tasks repository is on ${branch}, not your branch ${ctx.username}; run gojo sync`);
      const team = artifactsBranch(dir, ctx.domain.tasks.ref) || fail('cannot tell the tasks default (team) branch; set tasks.ref');
      if (sub === 'save') {
        tasksGit(dir, ['add', '-A'], 'git add failed');
        const staged = spawnSync('git', ['-C', dir, 'diff', '--cached', '--quiet'], { encoding: 'utf8' }).status !== 0;
        if (staged) {
          tasksGit(dir, ['commit', '--no-verify', '-q', '-m', opts.message || 'tasks: update'], 'git commit failed');
          say(`saved tasks on ${branch}`);
        } else note('nothing to save');
        if (opts.push) { tasksGit(dir, ['push', '-u', 'origin', branch], 'push failed'); say(`pushed ${branch} to origin`); }
        return;
      }
      if (repositoryDirty(dir)) fail('uncommitted task changes; run gojo task save first');
      const hasOrigin = Boolean(gitText(dir, ['remote', 'get-url', 'origin']));
      if (hasOrigin) {
        const f = spawnSync('git', ['-C', dir, 'fetch', '-q', 'origin', '--prune'], { encoding: 'utf8' });
        if (f.status !== 0) warn(`could not fetch the tasks repository: ${maskTextUrls((f.stderr || '').trim().slice(-200))}`);
      }
      tasksGit(dir, ['switch', '-q', team], `could not switch to ${team}`);
      // fail() exits without running finally; soft errors let the restore below always run.
      let problem = null;
      softErrors = true;
      try {
        if (hasOrigin && gitText(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${team}`])) {
          tasksGit(dir, ['merge', '--ff-only', '-q', `origin/${team}`], `${team} has diverged from origin/${team}; resolve it in ${dir}`);
        }
        const merged = spawnSync('git', ['-C', dir, 'merge', '--no-edit', '-q', branch], { encoding: 'utf8' });
        if (merged.status !== 0) {
          spawnSync('git', ['-C', dir, 'merge', '--abort'], { encoding: 'utf8' });
          fail(`merging ${branch} into ${team} conflicts; resolve it in ${dir}: ${(merged.stdout || merged.stderr || '').trim().slice(-200)}`);
        }
        say(`landed ${branch} on ${team}`);
        if (opts.push) { tasksGit(dir, ['push', 'origin', team], 'push failed'); say(`pushed ${team} to origin`); }
      } catch (e) {
        problem = e.message;
      } finally {
        softErrors = false;
        spawnSync('git', ['-C', dir, 'switch', '-q', branch], { encoding: 'utf8' });
        spawnSync('git', ['-C', dir, 'merge', '--ff-only', '-q', team], { encoding: 'utf8' });
      }
      if (problem) fail(problem);
    });
  }

  return fail(`unknown task subcommand: ${sub} (add|list|show|init|start|block|unblock|done|drop|move|share|save|land|repo)`);
}

// Every variable is an optional override of a default; none is needed for a
// normal install. The listing shows each default and flags the ones in effect.
const ENVIRONMENT_VARIABLES = [
  ['GOJO_WORKSPACE', 'the workspace chosen by `gojo workspaces use`, else ~/gojo/gojo', () => path.join(workspaceHome(), DEFAULT_WORKSPACE_NAME)],
  ['GOJO_WORKSPACE_HOME', '~/gojo', () => path.join(os.homedir(), DEFAULT_WORKSPACE_NAME)],
  ['GOJO_PROFILE', "domain.json 'profile', else settings defaultProfile, else base", () => DEFAULT_PROFILE],
  ['GOJO_CONFIG_HOME', '~/.gojo', () => path.join(os.homedir(), '.gojo')],
  ['GOJO_STATE_DIR', '~/.local/share/gojo', () => path.join(os.homedir(), '.local', 'share', 'gojo')],
  ['GOJO_SECRETS_FILE', '~/.gojo.json', () => path.join(os.homedir(), '.gojo.json')],
  ['GOJO_MCP_GATEWAY', 'http://127.0.0.1:3100 (port from GOJO_MCP_PORT)', () => 'http://127.0.0.1:3100'],
  ['GOJO_MCP_PACKAGES', '$CLAUDE_CONFIG_DIR/mcp-servers, else ~/.claude/mcp-servers', () => ''],
  ['CLAUDE_CONFIG_DIR', '~/.claude', () => path.join(os.homedir(), '.claude')],
];

// ── agent support: status, managed CLAUDE.md, hooks, foreach ────────────────
// Everything an agent inside a workspace needs in one call, and the Claude Code
// hooks that enforce the workspace rules. Read-only except agents-md/hooks.

function requireWorkspace(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run gojo from inside one or pass --workspace`);
  return ws;
}

/** One object describing the workspace, the current directory, drift, tasks and MCP health. */
async function buildStatus(ws, { cwd = process.cwd(), light = false } = {}) {
  const domain = loadDomain(ws);
  const raw = rawDomain(ws) || {};
  const ident = workspaceIdentity(raw, { username: settingsUsername() });
  const status = {
    gojo: VERSION,
    workspace: {
      name: workspaceLabel(ws), path: ws, team: ident.teamName, branch: gitText(ws, ['branch', '--show-current']) || null,
      profile: activeProfileName(ws), username: ident.username, userBranch: ident.userBranch,
    },
  };
  const incomplete = tryReadIncompleteSetup(ws);
  status.setup = incomplete
    ? { complete: false, resume: resumeCommand(incomplete.name, ws) }
    : { complete: true, resume: null };
  try { status.here = worktreeIdentity(ws, domain, cwd); } catch { status.here = null; }
  const lock = readDomainLock(ws, false);
  const problems = lock ? [...lockIdentityProblems(ws, domain, lock), ...lockedRepositoryProblems(ws, domain, lock)] : [];
  status.lock = { present: Boolean(lock), ok: Boolean(lock) && problems.length === 0, problems };
  status.repositories = (domain.repositories.items || []).map(normalizeRepo).map((item) => {
    const dest = safeDomainPath(ws, item.path, 'repository path');
    const cloned = fs.existsSync(path.join(dest, '.git'));
    const commit = cloned ? gitText(dest, ['rev-parse', 'HEAD']) : null;
    const locked = lock?.repositories?.[slashTrim(item.path)]?.commit || null;
    return {
      path: item.path, ref: item.ref || null, description: item.description || null, cloned,
      branch: cloned ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: cloned ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      commit, locked, drift: Boolean(commit && locked && commit !== locked),
    };
  });
  status.worktrees = groupedWorktrees(ws, domain).map((g) => ({
    group: g.group, repo: g.repo, declared: g.declared,
    worktrees: g.worktrees.map((w) => ({ ...w, dirty: light ? undefined : Boolean(gitText(path.resolve(ws, w.path), ['status', '--porcelain'])) })),
  }));
  status.tasks = { active: [], open: 0 };
  try {
    const T = await import('./src/tasks.mjs');
    const ctx = taskContext({ workspacePath: ws });
    const mine = T.loadTasks(ctx.roots).tasks.filter((t) => t.assignee === ctx.username && T.OPEN_STATES.includes(t.state));
    status.tasks = {
      open: mine.length,
      active: mine.filter((t) => t.state === 'working').map((t) => ({ id: t.id, title: t.title, scope: t.scope, repos: t.repos || [], branch: t.branch || t.id })),
    };
  } catch { /* no task tiers here */ }
  if (domain.mcp.enabled) {
    let rows = []; let unknown = [];
    try { ({ rows, unknown } = mcpInventory(ws)); } catch { /* inventory unavailable */ }
    const needed = rows.filter((r) => r.needed);
    status.mcp = {
      enabled: true, needed: needed.map((r) => r.name), unknown,
      missing: needed.filter((r) => r.unavailable || !r.configured).map((r) => r.name),
      gateway: light ? null : (() => { try { return gwRunning(mcpTarget(ws)); } catch { return false; } })(),
    };
  } else status.mcp = { enabled: false, needed: [], unknown: [], missing: [], gateway: null };
  if (!light) status.herdr = { installed: haveCmd('herdr') };
  status.agents = {
    claudeMd: agentsMdState(ws, domain),
    hooks: { workspace: hooksState('workspace', ws), user: hooksState('user', ws) },
  };
  return status;
}

/** A few lines for a human or an agent's session context. */
function statusLines(s) {
  const lines = [`gojo ${s.gojo} workspace ${s.workspace.name} (${s.workspace.path})${s.workspace.team ? `, team ${s.workspace.team}` : ''}${s.workspace.branch ? `, branch ${s.workspace.branch}` : ''}`];
  const h = s.here;
  if (!h) lines.push('here: outside any known repository of this workspace');
  else if (h.kind === 'main') lines.push(`here: ${h.agent} - READ-ONLY main clone. Do not edit or commit here; run: gojo worktree create ${h.group} ${h.repo} <task>`);
  else if (h.kind === 'worktree') lines.push(`here: ${h.agent} (task worktree, branch ${h.branch || 'detached'})`);
  else lines.push(`here: ${h.agent} (workspace root)`);
  lines.push(s.lock.present ? (s.lock.ok ? 'lock: ok' : `lock: DRIFT (${s.lock.problems.length}) - ${s.lock.problems.slice(0, 3).join('; ')}${s.lock.problems.length > 3 ? '; ...' : ''}. Ask the user before gojo sync --update-lock`) : 'lock: none (domain.lock.json missing)');
  if (s.setup && !s.setup.complete) lines.push(`setup: INCOMPLETE - run ${s.setup.resume}`);
  const trees = s.worktrees.reduce((n, g) => n + g.worktrees.length, 0);
  lines.push(`repositories: ${s.repositories.length} declared, ${s.repositories.filter((r) => !r.cloned).length} not cloned; task worktrees: ${trees}`);
  if (s.tasks.active.length) lines.push(`active tasks: ${s.tasks.active.map((t) => `${t.id} "${t.title}"${t.repos.length ? ` [${t.repos.join(', ')}]` : ''}`).join('; ')}`);
  if (s.mcp.enabled) lines.push(`mcp: ${s.mcp.needed.length} needed${s.mcp.missing.length ? `, MISSING ${s.mcp.missing.join(', ')} (gojo mcps missing; the user enters credentials)` : ', none missing'}${s.mcp.gateway === null ? '' : `, gateway ${s.mcp.gateway ? 'up' : 'down'}`}`);
  return lines;
}

async function cmdStatus(opts) {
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

// ── managed CLAUDE.md / AGENTS.md ───────────────────────────────────────────

const agentsMdFiles = (ws) => ['CLAUDE.md', ...(fs.existsSync(path.join(ws, 'AGENTS.md')) ? ['AGENTS.md'] : [])].map((n) => path.join(ws, n));

function renderAgentsBlock(ws, domain) {
  return agent.renderManagedBlock({
    repositories: (domain.repositories.items || []).map(normalizeRepo).map((r) => ({ path: r.path, ref: r.ref, description: r.description })),
    docs: slashTrim(domain.context.source), wiki: slashTrim(domain.wiki?.path || 'wiki'),
    artifacts: slashTrim(domain.artifacts?.path || 'artifacts'), root: slashTrim(domain.repositories.root),
  });
}

/** 'current' | 'stale' | 'missing' for the workspace's CLAUDE.md. */
function agentsMdState(ws, domain) {
  const file = path.join(ws, 'CLAUDE.md');
  if (!fs.existsSync(file)) return 'missing';
  try {
    const { changed } = agent.applyManagedBlock(fs.readFileSync(file, 'utf8'), renderAgentsBlock(ws, domain));
    return changed ? (/gojo:begin/.test(fs.readFileSync(file, 'utf8')) ? 'stale' : 'missing') : 'current';
  } catch { return 'stale'; }
}

/** Write (or with check, only compare) the managed block; returns the files that changed or differ. */
function syncAgentsMd(ws, domain, { check = false } = {}) {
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

function cmdAgentsMd(opts) {
  const ws = requireWorkspace(opts);
  const domain = loadDomain(ws);
  const changed = syncAgentsMd(ws, domain, { check: Boolean(opts.check) });
  if (opts.check) {
    if (changed.length) { for (const f of changed) warn(`${path.relative(ws, f)}: managed gojo block is out of date (run gojo agents-md)`); process.exitCode = 1; } else note('managed gojo blocks are current');
    return;
  }
  if (changed.length) for (const f of changed) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  else note('CLAUDE.md managed block already up to date');
}

// ── Claude Code hooks ───────────────────────────────────────────────────────

function hooksFile(scope, ws) {
  return scope === 'user' ? path.join(claudeConfigDir(), 'settings.json') : path.join(ws, '.claude', 'settings.local.json');
}

function readSettingsFile(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* fall through */ }
  fail(`${file} is not a JSON object; fix or remove it before gojo can manage its hooks`);
}

/** Whether gojo's hooks are registered (in any generated form) for every event of one scope. */
const hooksState = (scope, ws) => { const r = tryReadSettingsFile(hooksFile(scope, ws)); return !r.error && agent.hooksInstalled(r.value); };

/** readSettingsFile without exiting: { value } or { error }. */
function tryReadSettingsFile(file) {
  if (!fs.existsSync(file)) return { value: {} };
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { value };
  } catch { /* fall through */ }
  return { error: `${file} is not a JSON object; gojo cannot check or manage its hooks until it is fixed` };
}

/**
 * The hook invocation this installation writes: `gojo hook ` when `gojo` on
 * PATH is this very gojo.mjs, else `<node> <absolute gojo.mjs> hook `, so the
 * hooks run without PATH and a stale gojo elsewhere on PATH cannot shadow them.
 */
function hookCommandPrefix() {
  const script = realpathLoose(path.join(HERE, 'gojo.mjs'));
  try { return agent.hookCommandPrefix({ nodePath: process.execPath, scriptPath: script, pathValue: process.env.PATH || '' }); }
  catch (e) { throw new UserError(e.message); }
}

const hookProbeCache = new Map();
/**
 * Can this configured gojo hook command run here, and does what it runs
 * support `hook`? Probes `<command> hook --help` by direct argv (never through
 * a shell): legacy `gojo` through its PATH resolution, absolute forms as given.
 */
function probeHookCommand(parsed) {
  let argv;
  if (parsed.form === 'legacy') {
    const exe = agent.whichOnPath('gojo', process.env.PATH || '');
    if (!exe) return { ok: false, reason: '`gojo` is not on PATH' };
    argv = [exe, 'hook', '--help'];
  } else {
    for (const [label, file] of [['node', parsed.node], ['gojo.mjs', parsed.script]]) {
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return { ok: false, reason: `${label} ${file} does not exist (moved or upgraded?)` };
    }
    argv = [parsed.node, parsed.script, 'hook', '--help'];
  }
  const key = JSON.stringify(argv);
  if (!hookProbeCache.has(key)) {
    const r = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(argv[0]),
    });
    let result = { ok: true };
    if (r.error) result = { ok: false, reason: `cannot run ${argv[0]}: ${r.error.code || r.error.message}` };
    else if (r.status !== 0 || !/\bhook session-start\|pre-tool-use\|stop\b/.test(r.stdout || '')) {
      const said = gitFailureReason(r.stderr || r.stdout, `exit ${r.status}`).slice(0, 160);
      result = { ok: false, reason: `${parsed.form === 'legacy' ? argv[0] : 'it'} does not support gojo hook (${said})` };
    }
    hookProbeCache.set(key, result);
  }
  return hookProbeCache.get(key);
}

/**
 * Health of one scope's gojo hooks: { file, present, complete, current,
 * broken:[{ command, reason }], stale:[command] }. `current` compares with the
 * invocation this installation would write (null when it cannot build one).
 */
function hooksHealth(scope, ws) {
  const file = hooksFile(scope, ws);
  const read = tryReadSettingsFile(file);
  if (read.error) return { file, present: false, complete: false, current: false, broken: [], stale: [], error: read.error };
  const settings = read.value;
  const commands = agent.gojoHookCommands(settings);
  let prefix = null;
  try { prefix = hookCommandPrefix(); } catch { /* reported by doctor through the probe */ }
  const broken = [];
  const stale = [];
  for (const command of [...new Set(commands.map((c) => c.command))]) {
    const parsed = agent.parseGojoHookCommand(command);
    const probe = probeHookCommand(parsed);
    if (!probe.ok) broken.push({ command, reason: probe.reason });
    else if (prefix && command !== `${prefix}${parsed.event}`) stale.push(command);
  }
  return {
    file, present: commands.length > 0, complete: agent.hooksInstalled(settings),
    current: Boolean(prefix) && agent.hooksInstalled(settings, { commandPrefix: prefix }), broken, stale,
  };
}

/** Install or remove gojo's hook entries; returns true when the file changed. */
function manageHooks(scope, ws, { remove = false } = {}) {
  const file = hooksFile(scope, ws);
  assertNoSymlinkBelow(scope === 'user' ? claudeConfigDir() : ws, file, 'Claude settings');
  const current = readSettingsFile(file);
  // Removal needs no PATH or node resolution: it drops every generated form.
  const next = remove ? agent.removeHookSettings(current) : agent.mergeHookSettings(current, { commandPrefix: hookCommandPrefix() });
  const ours = (s) => JSON.stringify(Object.keys(agent.HOOK_EVENTS).map((e) => (s.hooks?.[e] || []).filter(agent.isGojoHookEntry)));
  if (ours(current) === ours(next)) return false;
  writeJson(file, next, scope === 'user');
  return true;
}

function cmdHooks(opts) {
  const sub = opts.positionals[0] || 'status';
  const scope = opts.scope || 'workspace';
  if (!['workspace', 'user'].includes(scope)) fail(`unknown hooks scope '${scope}' (workspace|user)`);
  const ws = scope === 'workspace' || sub === 'status' ? requireWorkspace(opts) : null;
  if (sub === 'status') {
    for (const s of ['workspace', 'user']) {
      const h = hooksHealth(s, ws);
      const state = h.error ? 'unreadable' : !h.present ? 'not installed' : h.broken.length ? 'installed, CANNOT RUN' : !h.complete ? 'incomplete' : h.stale.length ? 'installed (stale command)' : 'installed';
      note(`${s.padEnd(9)} ${state}  ${h.file}`);
      for (const b of h.broken) warn(`${s} hook \`${b.command}\` cannot run: ${b.reason}; main-clone and credential protections are OFF. Run gojo hooks install${s === 'user' ? ' --scope user' : ''}`);
      if (!h.broken.length && (h.stale.length || (h.present && !h.complete))) warn(`${s} hooks do not use this gojo's command; run gojo hooks install${s === 'user' ? ' --scope user' : ''} (gojo sync rewrites the workspace hooks)`);
    }
    return;
  }
  if (sub !== 'install' && sub !== 'uninstall') return fail('usage: gojo hooks [status]|install|uninstall [--scope workspace|user]');
  const changed = manageHooks(scope, ws, { remove: sub === 'uninstall' });
  note(`${changed ? (sub === 'install' ? 'installed' : 'removed') : 'already ' + (sub === 'install' ? 'installed' : 'absent')}: ${hooksFile(scope, ws)}`);
  if (sub === 'install' && scope === 'workspace') note('Claude sessions started inside a repository checkout (a main clone or task worktree) read that checkout\'s settings, not the workspace\'s; use --scope user for those (the hooks do nothing outside a gojo workspace)');
}

/** Sync's share of the agent setup: the CLAUDE.md block and the workspace hooks. */
function syncAgentFiles(ws, domain) {
  for (const f of syncAgentsMd(ws, domain)) note(`updated ${path.relative(ws, f)} (managed gojo block)`);
  try { if (manageHooks('workspace', ws)) note('installed gojo hooks in .claude/settings.local.json'); }
  catch (e) { warn(`gojo hooks were not installed (${e.message}): main-clone and credential protections are OFF; fix it and run gojo hooks install`); }
}

async function agentHook(event, input) {
  const cwd = input.cwd || process.cwd();
  if (event === 'pre-tool-use') {
    const tool = input.tool_name;
    const args = input.tool_input || {};
    const decision = tool === 'Bash'
      ? agent.decideBash({ command: args.command, cwd, secrets: secretsFile(), guardDenial })
      : agent.decideFileTool({ tool, input: args, cwd, secrets: secretsFile() });
    return agent.preToolUseDecision(decision);
  }
  const info = agent.findWorkspace(cwd);
  if (!info) return null; // outside a gojo workspace the hooks do nothing
  if (event === 'session-start') {
    const status = await buildStatus(info.ws, { cwd, light: true });
    const text = [...statusLines(status), 'Rules: see the gojo section of CLAUDE.md; the gojo-workspace skill explains the layout.'].join('\n');
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
  }
  if (event === 'stop') {
    if (input.stop_hook_active) return null;
    const domain = loadDomain(info.ws);
    const id = worktreeIdentity(info.ws, domain, cwd);
    if (id?.kind !== 'worktree' || !id.managed) return null;
    // Not gitText: it trims, which would eat the first status column.
    const changes = (spawnSync('git', ['-C', id.path, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
    if (!changes.length) return null;
    const newest = (files) => files.reduce((m, f) => { try { return Math.max(m, fs.statSync(f).mtimeMs); } catch { return m; } }, 0);
    const changed = newest(changes.map((l) => path.join(id.path, l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))));
    const policy = loadWorktreePolicy(info.ws, activeProfileDir(info.ws));
    // The marker keeps the exact notes directory name (a nested task name is not a valid agent name).
    const common = gitText(id.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const marker = findWorktreeMarker(common, id.path)?.marker ?? null;
    const dir = ensureActiveContext(info.ws, policy.contextRoot, id.group, id.repo, marker?.task || id.task);
    if (newest(fs.readdirSync(dir).map((n) => path.join(dir, n))) >= changed) return null;
    return { decision: 'block', reason: `Your task notes are behind your changes in ${id.agent}. Update ${path.join(dir, 'README.md')} (what changed, decisions, how to verify, PR links)${' and, for a tracked task, gojo task note <id> "<update>"'}, then finish.` };
  }
  return null;
}

// Stream the whole of stdin. fs.readFileSync(0) can throw EAGAIN on a
// non-blocking pipe under load, which would silently turn a hook decision into
// "allow"; the async iterator waits for the data instead.
async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function cmdHook(opts) {
  const event = opts.positionals[0];
  if (!['session-start', 'pre-tool-use', 'stop'].includes(event)) fail('usage: gojo hook session-start|pre-tool-use|stop (Claude Code passes the event as JSON on stdin)');
  quietWarnings = true;
  softErrors = true; // a hook never takes the session down: anything unexpected allows the action
  let input = {};
  try { if (!process.stdin.isTTY) input = JSON.parse((await readAllStdin()) || '{}'); } catch { input = {}; }
  try {
    const out = await agentHook(event, input);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (e) {
    if (process.env.GOJO_DEBUG === '1') process.stderr.write(`gojo hook ${event}: ${e.message}\n`);
  }
}

// ── foreach ─────────────────────────────────────────────────────────────────

/** Every main clone of the workspace: declared repositories plus the wiki/artifacts/tasks repositories. */
function mainCloneDirs(ws, domain) {
  const found = [];
  const root = safeDomainPath(ws, domain.repositories.root, 'repositories.root');
  if (fs.existsSync(root)) {
    for (const group of fs.readdirSync(root).sort()) {
      if (!fs.statSync(path.join(root, group)).isDirectory()) continue;
      for (const repo of fs.readdirSync(path.join(root, group)).sort()) {
        const source = path.join(root, group, repo);
        if (fs.existsSync(path.join(source, '.git'))) found.push({ group, repo, source });
      }
    }
  }
  for (const top of topLevelRepos(ws, domain).values()) if (fs.existsSync(path.join(top.source, '.git'))) found.push(top);
  return found;
}

/** The branch a task works on: --task may be a task id or a plain branch name. */
async function resolveTaskBranch(opts, ref) {
  if (/^t-[0-9a-z]{6}$/.test(ref)) {
    const T = await import('./src/tasks.mjs');
    const ctx = taskContext(opts);
    const task = T.loadTasks(ctx.roots).tasks.find((t) => t.id === ref);
    if (task) return { branch: task.branch || task.id, task };
  }
  return { branch: ref, task: null };
}

async function cmdForeach(opts) {
  const ws = requireWorkspace(opts);
  const command = opts.foreachArgs || [];
  if (!command.length) fail('usage: gojo foreach [--task T] [--repo group/repo]... [--json] -- <command...>');
  const domain = loadDomain(ws);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const only = new Set((opts.repoFlags || []).map((r) => agentRepoRef(r)));
  let targets = [];
  if (opts.task) {
    const { branch } = await resolveTaskBranch(opts, opts.task);
    const dir = taskDirectoryName(branch, policy);
    for (const g of groupedWorktrees(ws, domain)) {
      for (const w of g.worktrees) if (w.branch === branch || w.task === dir) targets.push({ group: g.group, repo: g.repo, task: w.task, cwd: path.resolve(ws, w.path), main: false });
    }
    if (!targets.length) fail(`no worktree for task ${opts.task} (${branch}); gojo worktree list shows what exists`);
  } else {
    targets = mainCloneDirs(ws, domain).map((c) => ({ group: c.group, repo: c.repo, task: null, cwd: c.source, main: true }));
  }
  if (only.size) targets = targets.filter((t) => only.has(`${t.group}/${t.repo}`));
  if (!targets.length) fail('no matching repositories');
  const results = [];
  for (const t of targets) {
    const label = `${t.group}/${t.repo}${t.task ? ` (${t.task})` : ''}`;
    const denied = t.main && path.basename(command[0]) === 'git' ? guardDenial(command.slice(1)) : null;
    if (denied) { results.push({ repo: `${t.group}/${t.repo}`, task: t.task, path: t.cwd, status: 1, skipped: `main clone is read-only: ${denied}` }); if (!opts.json) warn(`${label}: main clone is read-only (${denied}); use --task to run in worktrees`); continue; }
    if (!opts.json) process.stdout.write(`==> ${label}\n`);
    const r = spawnSync(command[0], command.slice(1), {
      cwd: t.cwd, encoding: 'utf8', stdio: opts.json ? 'pipe' : 'inherit',
      env: { ...process.env, GOJO_GROUP: t.group, GOJO_REPO: t.repo, ...(t.task ? { GOJO_TASK: t.task } : {}) },
    });
    results.push({ repo: `${t.group}/${t.repo}`, task: t.task, path: t.cwd, status: r.error ? 127 : (r.status ?? 1), ...(opts.json ? { stdout: r.stdout, stderr: r.stderr } : {}), ...(r.error ? { error: r.error.message } : {}) });
    if (r.error && !opts.json) warn(`${label}: ${r.error.message}`);
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  if (results.some((r) => r.status !== 0)) process.exitCode = 1;
}

/** Run `fn` with fail() throwing instead of exiting, so a caller can report one failure and go on. */
function softly(fn) {
  const previous = softErrors;
  softErrors = true;
  try { return fn(); } finally { softErrors = previous; }
}

function agentRepoRef(ref) {
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(String(ref))) fail(`'${ref}' is not a repository reference (use group/repo)`);
  return ref;
}

// ── worktree removal ────────────────────────────────────────────────────────

/** Remove one task worktree; refuses unmanaged, dirty or unpushed work unless forced. Keeps the notes. */
function removeTaskWorktree(source, dest, { force = false } = {}) {
  if (!fs.existsSync(path.join(source, '.git'))) fail(`worktree source is not a Git repository: ${source}`);
  const sourceGitDir = gitOutput(source, ['rev-parse', '--absolute-git-dir'], `could not resolve Git directory for ${source}`);
  const listed = (gitText(source, ['worktree', 'list', '--porcelain']) || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9)));
  if (!listed.includes(realpathLoose(dest))) fail(`${dest} is not a worktree of ${source}`);
  if (isWithin(realpathLoose(dest), realpathLoose(process.cwd()))) fail('the current directory is inside this worktree; leave it before removing it');
  const found = findWorktreeMarker(sourceGitDir, dest);
  const markerFile = found?.file || markerPath(sourceGitDir, dest);
  const marker = found?.marker ?? null;
  if (marker?.created_by !== 'gojo' && !force) fail(`${dest} was not created by gojo; pass --force to remove it anyway`);
  const branch = gitText(dest, ['branch', '--show-current']) || null;
  if (!force) {
    const dirty = gitText(dest, ['status', '--porcelain']);
    if (dirty) fail(`${dest} has uncommitted changes (commit or discard them, or pass --force):\n  ${dirty.split('\n').slice(0, 8).join('\n  ')}`);
    const unpushed = branch ? Number(gitText(source, ['rev-list', '--count', branch, '--not', '--remotes']) || 0) : 0;
    if (unpushed) fail(`branch ${branch} has ${unpushed} commit(s) that are on no remote (push them, or pass --force)`);
  }
  gitOutput(source, ['worktree', 'remove', ...(force ? ['--force'] : []), dest], `git worktree remove failed for ${dest}`);
  fs.rmSync(markerFile, { force: true });
  // Only a branch gojo made, and only when Git itself considers it merged.
  const branchDeleted = Boolean(branch && marker?.created_by === 'gojo' && spawnSync('git', ['-C', source, 'branch', '-d', branch], { encoding: 'utf8' }).status === 0);
  return { destination: dest, branch, branchDeleted };
}

/** `worktree prune`: forget vanished worktrees; with --merged, list (or with --apply remove) finished ones. */
function pruneWorktrees(ws, domain, opts) {
  const report = { pruned: [], merged: [], removed: [], kept: [] };
  for (const c of mainCloneDirs(ws, domain)) {
    const out = spawnSync('git', ['-C', c.source, 'worktree', 'prune', '-v'], { encoding: 'utf8' });
    for (const line of `${out.stdout || ''}${out.stderr || ''}`.split('\n').filter(Boolean)) report.pruned.push(`${c.group}/${c.repo}: ${line}`);
    const gitDir = gitText(c.source, ['rev-parse', '--absolute-git-dir']);
    if (!gitDir) continue;
    const markers = path.join(gitDir, 'gojo-worktrees');
    const live = new Set((gitText(c.source, ['worktree', 'list', '--porcelain']) || '').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realpathLoose(l.slice(9))));
    for (const name of fs.existsSync(markers) ? fs.readdirSync(markers) : []) {
      const file = path.join(markers, name);
      const marker = readJson(file, null);
      if (marker?.path && !live.has(realpathLoose(marker.path)) && !fs.existsSync(marker.path)) { fs.rmSync(file, { force: true }); report.pruned.push(`${c.group}/${c.repo}: stale marker for ${marker.path}`); continue; }
      if (!opts.merged || !marker?.path || !live.has(realpathLoose(marker.path)) || marker.created_by !== 'gojo') continue;
      const wt = marker.path;
      const label = `${c.group}/${c.repo} ${marker.task}`;
      const tip = gitText(wt, ['rev-parse', 'HEAD']);
      const clean = !gitText(wt, ['status', '--porcelain']);
      // A fresh worktree has no commits of its own: only finished work (commits that reached the base) is a candidate.
      const finished = marker.base_commit && marker.base_ref && tip && tip !== marker.base_commit
        && spawnSync('git', ['-C', wt, 'merge-base', '--is-ancestor', 'HEAD', marker.base_ref], { encoding: 'utf8' }).status === 0;
      if (!clean || !finished) { report.kept.push(`${label}: ${!marker.base_commit ? 'created before merge tracking' : !clean ? 'uncommitted changes' : 'not merged into ' + marker.base_ref}`); continue; }
      report.merged.push(label);
      if (opts.apply) {
        try { softly(() => removeTaskWorktree(c.source, wt)); report.removed.push(label); } catch (e) { report.kept.push(`${label}: ${e.message}`); }
      }
    }
  }
  return report;
}

function environmentHelp() {
  const width = Math.max(...ENVIRONMENT_VARIABLES.map(([name]) => name.length));
  const rows = ENVIRONMENT_VARIABLES.map(([name, fallback, value]) => {
    const set = process.env[name] || readEnv()[name] || '';
    const inEffect = set && path.resolve(set) !== path.resolve(value() || '\0') && set !== value();
    return `  ${name.padEnd(width)}  default: ${fallback}${inEffect ? `\n  ${' '.repeat(width)}  set:     ${set}` : ''}`;
  });
  return `Environment (optional overrides, also readable from .env; the defaults need none):\n${rows.join('\n')}\n`;
}

function helpText() {
  return `gojo — declarative agent-workspace reconciler

Usage: gojo <command> [options]   (gojo --version prints the version)

Domain workspace:
  new [name] [--team NAME] [--user NAME] [--wiki URL] [--artifacts URL]
      [--env-from DIR] [--profile NAME] [--path DIR] [--default] [--no-plugins]
      [--no-mcp] [--no-agents] [--resume] [--strict] [--trust]
                     create ~/gojo/<name> (default ~/gojo/gojo), copy an
                     environment in, install gojo's skills, record it (as the
                     default when it is the first one or --default is given)
                     and run the first sync; asks for the wiki and artifacts
                     repositories when interactive. --resume completes the
                     recorded setup in --path without prompting or overwriting
  clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]
                     clone a team workspace into ./<repo-name> (or dir; --home
                     puts it under ~/gojo), register it, run the first sync.
                     Never inside another workspace
  init [--profile NAME] [--repos] [--team NAME] [--trust]
                     make the current directory a workspace: write domain.json
                     with the environment found here (else your default, else
                     base), register it and run the first sync. Existing Git
                     checkouts are listed; --repos declares them as clones.
                     init <url> is deprecated: use clone
  trust [--show|--revoke] [--json] [--workspace DIR]
                     review, explicitly record, or revoke this machine's trust
                     in the shared commands, plugins, hooks, assets and MCPs
  workspaces [list]    list registered workspaces, teams, and the active one
  workspaces use <name|path>
                     switch the default workspace (alias: workspace use)
  workspaces add <name> <path>
                     register an existing workspace without switching
  workspaces remove <name|path>
                     forget an inactive workspace; never deletes its files
  identity [--user NAME]
                     show the username (settings, --user or OS), the OS,
                     and the <user>/<os> and team branch names
  branch [--team NAME] [--user NAME]|--common
                     create/switch to <username>/<mac|linux|windows>,
                     or back to the shared <teamName> branch; no push/commit
  sync [--no-plugins] [--no-mcp] [--no-agents] [--update-lock|--frozen] [--trust]
                     reconcile the domain; create/update or enforce its lock
  configure [--profile NAME] [--git-ssh URL] [-y] [--trust]
                     prepare this machine/workspace: select + verify the profile,
                     run declared environment checks and sync mandatory plugins
                     (alias: setup; no optional tool prompts)
  wiki [show|set <url> [--ref BRANCH]|unset]
                     the Markdown-only, human-first wiki: a workspace folder or
                     its own repository (cloned and locked; set looks for a
                     wiki branch)
  artifacts [show|set <url> [--ref BRANCH]|unset]
                     HTML and Markdown artifacts shared through a Git submodule;
                     without a repository they are local only and may be lost
  task add <title> [--scope user|mine|workspace|repo] [--repo group/repo] [--parent ID] [--body TEXT]
  task list [--all] [--scope S] [--repo group/repo] [--state S] [--tree] [--json]
  task show|init|start|block|unblock|done|drop <id> [--reason TEXT]
  task start <id> [--repo group/repo]... [--worktrees] [--branch NAME] [--base ref]
                     start the task and create one worktree per repository on one
                     branch (default: the task id); notes go in the task body
  task done <id> [--cleanup]
                     --cleanup removes the task's clean, pushed worktrees
  task status <id> [--json]   the task's worktrees: path, branch, dirty, unpushed
  task note <id> <text>       append a dated line to the task's Notes
  task move <id> <state>
  task share <id>      copy a user+workspace task into the workspace tier
  task save [-m MSG] [--push]   commit tasks-repo changes on your branch
  task land [--push]   merge your tasks branch into the team branch
  task repo [show|set <url> [--ref BRANCH]|unset]
                     tasks: in-discovery -> initialized -> working -> completed,
                     plus blocked and dropped. Tiers: user (~/gojo/tasks),
                     mine (workspace user branch only), workspace (team
                     branch), repo (the tasks repository, laid out by repo)
  doctor [--json]      validate domain state and local ignore invariants
                     (--json: {ok, failures, warnings, checks[]}; exit 1 when a check fails)
  status [--json]      one call for an agent: workspace, what the current directory
                     is (workspace, read-only main clone, task worktree), setup
                     completion/resume command, lock and repository drift, task
                     worktrees, active tasks, MCP health, whether CLAUDE.md and
                     the hooks are in place (exit 1 outside a workspace)
  agents-md [--check]  write the managed gojo section of the workspace CLAUDE.md
                     (and AGENTS.md when present) from domain.json; sync does it
                     too (--no-agents skips). --check only reports a stale block
  hooks [status]|install|uninstall [--scope workspace|user]
                     Claude Code hooks: SessionStart context, a PreToolUse guard
                     (edits, obvious Bash writes and git writes in main clones,
                     credential reads) and a Stop reminder to update task notes.
                     sync installs them in the workspace's .claude/settings.local.json;
                     --scope user covers sessions started inside a repository
                     checkout. The command is an absolute <node> <gojo.mjs> pair
                     unless gojo on PATH is this same file; doctor fails when an
                     installed hook cannot run. They do nothing outside a gojo
                     workspace
  foreach [--task T] [--repo group/repo]... [--json] -- <command...>
                     run a command in each worktree of task T (an id or branch),
                     or without --task in every main clone (read-only git only);
                     exit 1 when any run fails
  publish [--origin URL] [--branch NAME] [--apply] [--push]
                     publish the workspace as a Git superproject: declared repos
                     become submodule gitlinks. Dry run by default; --apply commits
                     locally, --push also pushes (never forces, never pushes child
                     repos). Run gojo sync --update-lock first.
  worktree create <group> <repo> <task> [--base ref] [--locked-base] [--herdr [--no-focus]]
  worktree create artifacts|wiki <task> [--base ref] [--herdr [--no-focus]]
                     shorthand for the artifacts or wiki repository's own task worktree
                     --locked-base: with no policy remote base, start from the
                     commit domain.lock.json pins for the repository
  worktree path <group> <repo> <task>
                     print a task worktree's path
  worktree remove <group> <repo> <task> [--force]
                     remove a gojo-made worktree; refuses uncommitted or unpushed
                     work without --force; keeps the notes and unmerged branch
  worktree prune [--merged] [--apply] [--json]
                     forget vanished worktrees; --merged lists (--apply removes)
                     clean worktrees whose commits all reached their base
  worktree list [--json]
                     task worktrees grouped by repository, with agent names
                     (<repo>/<task>)
  worktree whoami [--json|--shell]
                     the agent identity of the current directory
  repo list [--json]
  repo update [group/repo] [--ff-only] [--json]
                     fetch, then fast-forward each main clone's declared branch to
                     origin/<ref>. Never moves another branch, merges, resets or
                     touches uncommitted work; a clone on another branch, dirty,
                     diverged or unreachable is reported and exits 1. --json: one
                     array of {path,status,reason,from,to}. Then gojo sync
                     --update-lock. gojo repos is the same command
  repo add <url|group/repo> [--ref B] [--path P] [--group G]
                     declare a repository in domain.json (it does not clone).
                     The path comes from the URL (Azure DevOps:
                     <root>/<project>/<repo>, organization ignored) and the
                     branch is develop, else master, else main, else asked.
                     Run gojo sync --update-lock afterwards to clone, register
                     and lock it
  repo remove <path|group/repo> [--force]
                     drop the declaration; gojo sync --update-lock then drops
                     its lock entry and unregisters its submodule, while the
                     clone and its worktrees stay on disk (--force skips the
                     dirty-clone check)
  shell-init [zsh|bash]
                     opt-in shell integration: a claude function that exports
                     GOJO_AGENT and warns in read-only main clones; with
                     GOJO_HERDR=1 and herdr installed, a worktree opens in herdr
  worktree context-path <group> <repo> <task>
                     local notes directory for one task worktree
  worktree guard <group> <repo> <git-args...>
                     allow/deny a Git command in a read-only main clone

Agent capabilities (host processes only):
  mcps [available|needed|configured|missing] [--json]
                     MCPs of the environment: available, needed by this
                     workspace (domain.json mcp.servers), configured here
  add-mcp <name>       mark it needed by this workspace, store credentials,
                     configure Claude Code, start the gateway
  mcp up|down|restart|status
                     run the gateway on this machine; it serves only the routes
                     this workspace selects, with only their credentials
  mcp use [name...]|--all|--none|--reset
                     choose which declared MCPs this machine enables
                     (domain.local.json mcp.servers); run bare on a TTY to pick
                     interactively; --reset falls back to the shared set
  mcp clients          register declared MCPs in Claude Code, Cursor and Claude
                       Desktop without starting the gateway
  mcp check [name...]  MCP initialize handshake for manifest/named routes
  mcp logs [-f]        gateway log
  mcp import --from <file> [--overwrite]
                     import gateway credentials into ~/.gojo.json
  mcp bundle add <file.mcpb> [--name ROUTE] [--set key=value]... [--replace]
                     make an MCP Bundle available in the environment: copy it into
                     <environment>/bundles, pin its sha256, map user_config
                     (--replace turns an existing stdio route into the bundle)
  mcp bundle list|inspect <file>|remove <route>
  mcp bundle sync       fetch Git bundleSources and cache their .mcpb files
  profile list|create|validate|use
                     manage environments: workspace (.gojo/profiles/<name>,
                     several per workspace; create --in-domain), bundled,
                     home and Git-backed; use <name> switches the workspace
  settings [show]|set defaultProfile <name>|set username <name>|set workspace <path>
                     inspect or set machine defaults (~/.gojo/settings.json);
                     username names the <user>/<os> branch and is never shared
  skills [list]|install [--scope user|workspace|directory] [name...]
                     skills bundled with gojo. gojo-setup installs into the Claude
                     config home; the gojo-* workspace skills install only into
                     the current workspace (--scope workspace) or the gojo
                     directory ~/gojo (--scope directory), never the config home
  plugins [status|sync]
                     install mandatory APM plugins into Claude
  env [--export]       list stored credential names (--export prints values)
  run <command>        run a command with those credentials in its environment

Optional host tools (not required by setup):
  orca install|start|stop|status
  herdr [install]      install herdr (Homebrew on macOS)
  herdr sync [--recreate] [--json]
                     one herdr space per cloned, declared repository (never focuses)
  herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]
                     open (and focus) the repository space or an existing Gojo
                     task worktree as a tab; never clones or creates worktrees

Flags:
  --no-mcp             new/sync/configure: skip the MCP gateway and client
                       registration, and do not fetch Git bundle sources
                       (retry later with gojo mcp bundle sync)
  --no-plugins         new/sync/configure: skip APM and profile plugins
  --trust              new/init/sync/configure: explicitly record the reviewed
                       shared executable surface for this invocation (-y is not trust)

${environmentHelp()}`;
}

function help() { process.stdout.write(helpText()); }

/**
 * Only the entries of one command, cut from the global help text so the two never drift:
 * an entry starts at a line indented by exactly two spaces and runs over its deeper-indented lines.
 */
function commandHelp(cmd) {
  // Internal plumbing, not a user command: kept out of the general help, but the
  // doctor's probe (`gojo hook --help`) reads its usage line to check a hook.
  if (cmd === 'hook') return 'usage: gojo hook session-start|pre-tool-use|stop (internal; Claude Code passes the event as JSON on stdin)\n';
  const wanted = { tasks: 'task', repos: 'repo', workspace: 'workspaces', setup: 'configure' }[cmd] || cmd;
  const blocks = [];
  let current = null;
  for (const line of helpText().split('\n')) {
    if (/^  \S/.test(line)) { current = [line]; blocks.push(current); }
    else if (current && /^ {3,}\S/.test(line)) current.push(line);
    else current = null;
  }
  const selected = blocks.filter((block) => /^  (\S+)/.exec(block[0])?.[1] === wanted);
  return selected.length ? `${selected.map((block) => block.join('\n')).join('\n')}\n` : '';
}

// ── main ────────────────────────────────────────────────────────────────────
// ── positional arity ────────────────────────────────────────────────────────
// Positionals after the command word (after the subcommand for nested entries).
// Infinity = variable. An unknown subcommand is not checked here: the command's
// own `unknown ... subcommand` error stays the single source of truth. Every
// dispatcher case needs a row (a test diffs the two), so new commands cannot forget it.
const TASK_ARITY = {
  status: 1, note: Infinity, list: 0, show: 1, add: Infinity, init: 1, start: 1, block: 1, unblock: 1, done: 1, drop: 1, move: 2, share: 1, save: 0, land: 0,
  repo: { show: 0, set: 1, unset: 0 },
};
const WORKSPACES_ARITY = { list: 0, use: 1, switch: 1, add: 2, register: 2, remove: 1, forget: 1 };
const REPO_ARITY = { list: 0, add: 1, remove: 1, update: 1 };
const ARITY = {
  sync: 0, configure: 0, setup: 0, trust: 0, doctor: 0, publish: 0, branch: 0, identity: 0, env: 0, status: 0, 'agents-md': 0, foreach: 0, hook: 1,
  new: 1, init: 1, clone: 2, 'add-mcp': 1, 'shell-init': 1, mcps: 1,
  run: Infinity,
  worktree: { list: 0, whoami: 0, path: 3, 'context-path': 3, create: 3, remove: 3, prune: 0 },
  repo: REPO_ARITY,
  repos: REPO_ARITY,
  hooks: { status: 0, install: 0, uninstall: 0 },
  profile: { list: 0, validate: 1, use: 1, create: 1 },
  workspaces: WORKSPACES_ARITY,
  workspace: WORKSPACES_ARITY,
  settings: { show: 0, set: 2 },
  plugins: { status: 0, list: 0, sync: 0 },
  wiki: { show: 0, set: 1, unset: 0 },
  artifacts: { show: 0, set: 1, unset: 0 },
  task: TASK_ARITY,
  tasks: TASK_ARITY,
  skills: { list: 0, install: Infinity },
  mcp: {
    up: 0, restart: 0, down: 0, status: 0, clients: 0, use: Infinity, import: 0, logs: 0, check: Infinity,
    bundle: { list: 0, sync: 0, inspect: 1, add: 1, remove: 1 },
  },
  herdr: { install: 0, sync: 0, open: 3 },
  orca: { install: 0, start: 0, stop: 0, status: 0 },
};
// A specific stray argument that deserves a pointer instead of the generic text.
const STRAY_HINTS = {
  'mcp clients status': "use gojo mcp status (read-only) to check the gateway",
};

function checkArity(cmd, opts, rest) {
  if (!cmd || !Object.hasOwn(ARITY, cmd) || (cmd === 'worktree' && rest[0] === 'guard')) return;
  let rule = ARITY[cmd];
  let used = 0; // positionals consumed by subcommand words
  let label = cmd;
  while (rule && typeof rule === 'object') {
    const sub = opts.positionals[used];
    if (sub === undefined || !Object.hasOwn(rule, sub)) return;
    rule = rule[sub];
    label += ` ${sub}`;
    used += 1;
  }
  const strays = opts.positionals.slice(used + (Number.isFinite(rule) ? rule : opts.positionals.length));
  if (!strays.length) return;
  const hint = STRAY_HINTS[`${label} ${strays[0]}`];
  const more = strays.length > 1 ? ` (+${strays.length - 1} more)` : '';
  const help = commandHelp(cmd) ? `gojo ${cmd} --help` : 'gojo --help';
  fail(`unexpected argument '${strays[0]}'${more} for gojo ${label}${hint ? `; ${hint}` : ` (see ${help})`}`);
}

async function main(argv) {
  let cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === 'run') return cmdRun({ positionals: rest });
  if (cmd && cmd.startsWith('-')) { rest = argv; cmd = undefined; }

  const opts = { hostCreds: false, up: false, noLink: false, workdir: '', follow: false, print: false, positionals: [] };
  if (cmd === 'foreach') { const at = rest.indexOf('--'); if (at >= 0) { opts.foreachArgs = rest.slice(at + 1); rest = rest.slice(0, at); } }
  const rawGuardArgs = cmd === 'worktree' && rest[0] === 'guard';
  guardedInvocation = rawGuardArgs;
  for (let i = 0; i < rest.length; i++) {
    if (rawGuardArgs) { opts.positionals = rest; break; } // Git flags belong to the guarded command
    const a = rest[i];
    if (a === '-f' || a === '--follow') opts.follow = true;
    else if (a === '--git-ssh') opts.gitSsh = rest[++i] || '';
    else if (a === '--workspace') {
      const dir = rest[++i] || fail('--workspace needs a path');
      opts.workspacePath = posixPath(path.resolve(dir));
      workspaceOverride = opts.workspacePath; // this invocation only; never persisted
    }
    else if (a === '--default') opts.makeDefault = true;
    else if (a === '--home') opts.home = true;
    else if (a === '--repos') opts.repos = true;
    else if (a === '--orca') opts.orca = true;
    else if (a === '--herdr') opts.herdr = true;
    else if (a === '--origin') opts.origin = rest[++i] || '';
    else if (a === '--branch') opts.branch = rest[++i] || '';
    else if (a === '--apply') opts.apply = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--force-origin') opts.forceOrigin = true;
    else if (a === '--skip-uncloned') opts.skipUncloned = true;
    else if (a === '--resolve-remote') opts.resolveRemote = true;
    else if (a === '--focus') opts.focus = true;
    else if (a === '--no-focus') opts.focus = false;
    else if (a === '--recreate') opts.recreate = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--trust') opts.trust = true;
    else if (a === '--show') opts.show = true;
    else if (a === '--revoke') opts.revoke = true;
    else if (a === '--shell') opts.shell = true;
    else if (a === '--group') opts.group = rest[++i] || '';
    else if (a === '-y' || a === '--yes') opts.yes = true;
    else if (a === '--export') opts.export = true;
    else if (a === '--scaffold') opts.scaffold = true;
    else if (a === '--no-plugins') opts.noPlugins = true;
    else if (a === '--no-mcp') opts.noMcp = true;
    else if (a === '--no-agents') opts.noAgents = true;
    else if (a === '--resume') opts.resume = true;
    else if (a === '--worktrees') opts.worktrees = true;
    else if (a === '--merged') opts.merged = true;
    else if (a === '--cleanup') opts.cleanup = true;
    else if (a === '--ff-only') opts.ffOnly = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--task') opts.task = rest[++i] || '';
    else if (a === '--update-lock') opts.updateLock = true;
    else if (a === '--frozen') opts.frozen = true;
    else if (a === '--base') opts.base = rest[++i] || '';
    else if (a === '--locked-base') opts.lockedBase = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--no-start') opts.noStart = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--none') opts.none = true;
    else if (a === '--reset') opts.reset = true;
    else if (a === '--replace') opts.replace = true;
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--from') opts.from = rest[++i] || '';
    else if (a === '--path') opts.path = rest[++i] || '';
    else if (a === '--in-domain') opts.inDomain = true;
    else if (a === '--env-from') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--env-from needs a value');
      opts.envFrom = rest[++i];
    }
    else if (a === '--team') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--team needs a value');
      opts.team = rest[++i];
    }
    else if (a === '--wiki') opts.wiki = rest[++i] || '';
    else if (a === '--artifacts') opts.artifacts = rest[++i] || '';
    else if (a === '--ref') opts.ref = rest[++i] || '';
    else if (a === '--scope') opts.scope = rest[++i] || '';
    else if (a === '--repo') (opts.repoFlags ||= []).push(rest[++i] || '');
    else if (a === '--parent') opts.parent = rest[++i] || '';
    else if (a === '--state') opts.state = rest[++i] || '';
    else if (a === '--tree') opts.tree = true;
    else if (a === '-m' || a === '--message') opts.message = rest[++i] || '';
    else if (a === '--body') opts.body = rest[++i] || '';
    else if (a === '--reason') opts.reason = rest[++i] || '';
    else if (a === '--user') {
      const value = rest[i + 1];
      if (!value || value.startsWith('-')) fail('--user needs a value');
      opts.user = rest[++i];
    }
    else if (a === '--common') opts.common = true;
    else if (a === '--profile') opts.profile = rest[++i] || '';
    else if (a === '--name') opts.name = rest[++i] || '';
    else if (a === '--set') (opts.set ||= []).push(rest[++i] || '');
    else if (a === '-h' || a === '--help') { const text = cmd ? commandHelp(cmd) : ''; if (text) process.stdout.write(text); else help(); return; }
    else if (a === '-v' || a === '--version') { console.log(`gojo ${VERSION}`); return; }
    else if (a.startsWith('-')) fail(`unknown option: ${a} (see gojo --help)`);
    else opts.positionals.push(a); // e.g. `gojo orca start`
  }

  invocationOptions = opts;
  checkArity(cmd, opts, rest);
  if (opts.resume && cmd !== 'new') fail('--resume is only valid with gojo new');
  if (opts.home && cmd !== 'clone') fail('--home is only valid with gojo clone');
  if (opts.repos && cmd !== 'init') fail('--repos is only valid with gojo init');
  if (opts.trust && !['new', 'init', 'clone', 'sync', 'configure', 'setup'].includes(cmd)) {
    fail('--trust is only valid with gojo new, init, clone, sync or configure');
  }
  if (cmd && Object.hasOwn(ARITY, cmd)) runTrustMigration(cmd);
  requireRegisteredWorkspace(cmd, opts);
  announceWorkspace(cmd, opts);
  switch (cmd) {
    case 'configure':
    case 'setup': return cmdSetup(opts);
    case 'sync': return syncDomain(opts);
    case 'trust': return cmdTrust(opts);
    case 'doctor': return doctorDomain(opts);
    case 'status': return cmdStatus(opts);
    case 'agents-md': return cmdAgentsMd(opts);
    case 'hooks': return cmdHooks(opts);
    case 'hook': return cmdHook(opts);
    case 'foreach': return cmdForeach(opts);
    case 'worktree': return cmdWorktree(opts);
    case 'shell-init': return cmdShellInit(opts);
    case 'repo':
    case 'repos': return cmdRepo(opts);
    case 'publish': return cmdPublish(opts);
    case 'mcps': return cmdMcps(opts);
    case 'mcp': return cmdMcp(opts);
    case 'profile': return cmdProfile(opts);
    case 'settings': return cmdSettings(opts);
    case 'workspace':
    case 'workspaces': return cmdWorkspaces(opts);
    case 'plugins': return cmdPlugins(opts);
    case 'env': return cmdEnv(opts);
    case 'run': return cmdRun(opts);
    case 'add-mcp': return cmdAddMcp(opts);
    case 'orca': {
      const sub = opts.positionals[0];
      if (sub === 'install') return installOrca();
      if (sub === 'start') return cmdOrcaStart();
      if (sub === 'stop') return cmdOrcaStop();
      if (sub === 'status' || !sub) return cmdOrcaStatus();
      return fail(`unknown orca subcommand: ${sub} (install|start|stop|status)`);
    }
    case 'herdr': return cmdHerdr(opts);
    case 'init': return cmdInit(opts);
    case 'clone': return cmdClone(opts);
    case 'new': return cmdNew(opts);
    case 'identity': return cmdIdentity(opts);
    case 'branch': return cmdBranch(opts);
    case 'task':
    case 'tasks': return cmdTask(opts);
    case 'wiki': return cmdWikiOrArtifacts('wiki', opts);
    case 'artifacts': return cmdWikiOrArtifacts('artifacts', opts);
    case 'skills': return cmdSkills(opts);
    case undefined: help(); return;
    default: fail(`unknown command: ${cmd} (see gojo --help)`);
  }
}

// A closed pipe (e.g. `gojo task list | head -1`) is a normal way to stop reading.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e) => { if (e?.code === 'EPIPE') process.exit(0); throw e; });
}
const reportFatal = (e) => {
  const { text, exitCode } = describeFatal(e, { debug: process.env.GOJO_DEBUG === '1' });
  if (text) { try { process.stderr.write(`${text}\n`); } catch { /* stderr closed */ } }
  process.exit(exitCode);
};
process.on('uncaughtException', reportFatal);
process.on('unhandledRejection', reportFatal);
installPendingRecoveryHint();
try {
  await main(process.argv.slice(2));
} catch (e) {
  reportFatal(e);
}
