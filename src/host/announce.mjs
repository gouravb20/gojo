import path from 'node:path';
import { currentDirectory, resolveWorkspace, samePlace, workspaceLabel } from '../core/workspace.mjs';
import { fail } from '../cli/output.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { workspaceContaining, workspaceEntries } from '../workspaces.mjs';
// `console` is machine-wide (one gateway, every workspace), so it names no workspace and needs none registered.
export const NO_ANNOUNCE = new Set([undefined, 'help', 'new', 'init', 'clone', 'trust', 'workspaces', 'workspace', 'settings', 'skills', 'identity', 'env', 'run', 'orca', 'shell-init', 'hook', 'autoupdate', 'console']);

export const READ_ONLY_SUBCOMMANDS = {
  worktree: ['list', 'path', 'context-path', 'whoami', 'guard'],
  repo: ['list'],
  repos: ['list'],
  wiki: ['show'],
  artifacts: ['show', 'status', 'url', 'open', 'path'], // open may mount the folder on the running gateway, a runtime change only
  docs: ['list', 'view'], // 'finish' is handled below
  task: ['list', 'show', 'tree', 'status'],
  tasks: ['list', 'show', 'tree', 'status'],
  hooks: ['status'],
  mcp: ['status', 'logs', 'check', 'inspect', 'list'], // 'bundle' and 'clients' are handled below
  profile: ['list', 'validate', 'show'],
  plugins: ['status', 'list', 'show'],
};

export const ALWAYS_READ_ONLY = new Set(['doctor', 'mcps', 'status', 'finish', 'context']);

export const DEFAULT_SUBCOMMAND = { worktree: 'list', repo: 'list', repos: 'list', docs: 'list', wiki: 'show', artifacts: 'show', task: 'list', tasks: 'list', mcp: 'status', profile: 'list', plugins: 'status', hooks: 'status' };

export function isMutatingCommand(cmd, opts) {
  if (cmd === 'trust') return !opts.show;
  if (!cmd || ALWAYS_READ_ONLY.has(cmd) || NO_ANNOUNCE.has(cmd)) return false;
  const readOnly = READ_ONLY_SUBCOMMANDS[cmd];
  if (!readOnly) return true; // sync, setup, add-mcp, publish, branch, herdr, ...
  const sub = opts.positionals[0] || DEFAULT_SUBCOMMAND[cmd];
  if ((cmd === 'task' || cmd === 'tasks') && sub === 'repo') return !['show', undefined].includes(opts.positionals[1]);
  if (cmd === 'docs' && sub === 'finish') return Boolean(opts.apply || opts.cleanup); // without them it only plans
  if (cmd === 'mcp' && sub === 'bundle') return !['list', undefined].includes(opts.positionals[1]);
  if (cmd === 'mcp' && sub === 'clients') return !(opts.status || opts.json); // --status/--json only read
  return !readOnly.includes(sub);
}

// A directory that merely contains a domain.json may be a repository checkout,
// not the user's workspace: reporting commands may use it, writes need registration.
export function requireRegisteredWorkspace(cmd, opts) {
  if (!isMutatingCommand(cmd, opts)) return;
  const resolved = resolveWorkspace();
  if (resolved.source === 'cwd' && resolved.registered === false) {
    fail(`${resolved.dir} has a domain.json but is not registered; run gojo workspaces add ${path.basename(resolved.dir)} ${resolved.dir} or pass --workspace ${resolved.dir}`);
  }
}

// One line on stderr (stdout carries parseable output) whenever the effective
// workspace is not what the registry default or the current directory suggests.
export function announceWorkspace(cmd, opts) {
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
      env: 'GOJO_WORKSPACE',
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
