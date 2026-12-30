#!/usr/bin/env node
// gojo — declarative agent-workspace CLI.
//
// No dependencies: Node 18+ built-ins only. Runs on macOS, Linux, WSL2 and
// native Windows. Docker/Orca image packaging is intentionally not bundled.

import { commandHelp as registryHelp, help, workspaceHelp } from './src/cli-help.mjs';
import { findCommand } from './src/commands/registry.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { currentDirectory } from './src/core/workspace.mjs';
import { workspaceContaining, workspaceEntries } from './src/workspaces.mjs';
import { readGojoSettings, settingsUsername } from './src/core/settings.mjs';
import { domainFile, rawDomain } from './src/domain/store.mjs';
import { fail, fatalText, invocation, softly } from './src/cli/output.mjs';
import { workspaceIdentity } from './src/identity.mjs';
import { gitText } from './src/core/git.mjs';
import { declaredRepositories, loadDomain } from './src/domain/load.mjs';
import { safeDomainPath } from './src/core/paths.mjs';
import { posixPath, readEnv, VERSION } from './src/core/env.mjs';
import { finishStrict, strictRequested } from './src/diagnostics.mjs';
import { runTrustMigration } from './src/services/trust-gate.mjs';
import { announceWorkspace, requireRegisteredWorkspace } from './src/host/announce.mjs';
import { describeFatal } from './src/errors.mjs';
import { installPendingRecoveryHint } from './src/new-setup.mjs';
import { addUserToolDirsToPath } from './src/core/tools.mjs';
import { checkArity } from './src/cli/arity.mjs';
import { parseClientIds } from './src/mcp/client-state.mjs';

// The commands that accept --strict and read GOJO_STRICT.
const STRICT_COMMANDS = ['new', 'setup', 'sync', 'doctor'];

/** `gojo <command> --help` (narrowed to one subcommand when given); '' for an unknown command. */
function commandHelp(cmd, sub = '') { return registryHelp(cmd, { sub }); }

/** Bare `gojo`: a short status summary inside a workspace, the full short help outside one. */
function bareHelp() {
  const cwd = currentDirectory();
  let inside = null;
  try { inside = cwd ? workspaceContaining(cwd, workspaceEntries(readGojoSettings())) : null; } catch { inside = null; }
  if (!inside || !fs.existsSync(domainFile(inside.path))) return help();
  const ws = inside.path;
  let summary;
  try {
    summary = softly(() => {
      const raw = rawDomain(ws) || {};
      const team = workspaceIdentity(raw, { username: settingsUsername() }).teamName;
      const branch = gitText(ws, ['branch', '--show-current']) || '(detached)';
      const repos = declaredRepositories(loadDomain(ws));
      const cloned = repos.filter((repo) => fs.existsSync(path.join(safeDomainPath(ws, repo.path, 'repository path'), '.git'))).length;
      return [
        `Workspace  ${inside.name || path.basename(ws)}  ${ws}`,
        `Branch     ${branch}${team ? `  (team ${team})` : ''}`,
        `Repos      ${repos.length} declared, ${cloned} cloned; gojo status shows drift and worktrees`,
      ];
    });
  } catch {
    summary = [`Workspace  ${inside.name || path.basename(ws)}  ${ws}`, 'gojo doctor names the fix for what could not be read here'];
  }
  process.stdout.write(workspaceHelp(summary));
}

// ── dispatch ────────────────────────────────────────────────────────────────
// The code each registry command runs, keyed by its canonical name (aliases
// resolve through the registry first). A test checks this matches the
// registry exactly. As commands move into src/commands/<name>.mjs, their
// registry entry gains a load() and the row here goes away.
async function main(argv) {
  // Installers put tools in ~/.local/bin, which a fresh shell may lack on
  // PATH; every command looks there too (appended, so PATH wins).
  addUserToolDirsToPath();
  let cmd = argv[0];
  let rest = argv.slice(1);
  if (cmd === 'run' && rest.length === 1 && ['-h', '--help'].includes(rest[0])) { process.stdout.write(commandHelp('run')); return; }
  if (cmd === 'run') return (await import('./src/commands/run.mjs')).run({ positionals: rest });
  if (cmd && cmd.startsWith('-')) { rest = argv; cmd = undefined; }

  const opts = { hostCreds: false, up: false, noLink: false, workdir: '', follow: false, print: false, positionals: [] };
  if (cmd === 'foreach') { const at = rest.indexOf('--'); if (at >= 0) { opts.foreachArgs = rest.slice(at + 1); rest = rest.slice(0, at); } }
  // The value of a flag that takes one. A missing or empty value is an error
  // rather than an empty string. A value that starts with a dash is passed on
  // (ref and URL validators reject it with a precise message), except for the
  // flags that name things and never legitimately start with one.
  let i = 0;
  const value = (flag, { text = false, noDash = false } = {}) => {
    const v = rest[i + 1];
    if (v === undefined || (!text && v === '') || (noDash && v.startsWith('-'))) fail(`${flag} needs a value`);
    i += 1;
    return v;
  };
  const rawGuardArgs = cmd === 'worktree' && rest[0] === 'guard';
  invocation.guarded = rawGuardArgs;
  for (; i < rest.length; i++) {
    if (rawGuardArgs) { opts.positionals = rest; break; } // Git flags belong to the guarded command
    const a = rest[i];
    if (a === '-f' || a === '--follow') opts.follow = true;
    else if (a === '--git-ssh') opts.gitSsh = value('--git-ssh');
    else if (a === '--workspace') {
      const dir = value('--workspace');
      opts.workspacePath = posixPath(path.resolve(dir));
      invocation.workspaceOverride = opts.workspacePath; // this invocation only; never persisted
    }
    else if (a === '--default') opts.makeDefault = true;
    else if (a === '--home') opts.home = true;
    else if (a === '--repos') {
      if (cmd === 'start') for (const name of String(value('--repos', { noDash: true })).split(',')) (opts.repoFlags ||= []).push(name.trim());
      else opts.repos = true;
    }
    else if (a === '--orca') opts.orca = true;
    else if (a === '--herdr') opts.herdr = true;
    else if (a === '--origin') opts.origin = value('--origin');
    else if (a === '--branch') opts.branch = value('--branch');
    else if (a === '--apply') opts.apply = true;
    else if (a === '--draft') opts.draft = true;
    else if (a === '--docs') opts.docs = true;
    else if (a === '--untrack') opts.untrack = true;
    else if (a === '--scratch') opts.scratch = true;
    else if (a === '--local') opts.local = true;
    else if (a === '--no-open') opts.noOpen = true;
    else if (a === '--exclude') (opts.exclude ||= []).push(value('--exclude', { noDash: true }));
    else if (a === '--remove') opts.remove = true;
    else if (a === '--commit') opts.commit = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--force-origin') opts.forceOrigin = true;
    else if (a === '--skip-uncloned') opts.skipUncloned = true;
    else if (a === '--resolve-remote') opts.resolveRemote = true;
    else if (a === '--focus') opts.focus = true;
    else if (a === '--no-focus') opts.focus = false;
    else if (a === '--recreate') opts.recreate = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--offline') opts.offline = true;
    else if (a === '--trust') opts.trust = true;
    else if (a === '--show') opts.show = true;
    else if (a === '--revoke') opts.revoke = true;
    else if (a === '--shell') opts.shell = true;
    else if (a === '--group') opts.group = value('--group');
    else if (a === '-y' || a === '--yes') opts.yes = true;
    else if (a === '--export') opts.export = true;
    else if (a === '--scaffold') opts.scaffold = true;
    else if (a === '--no-plugins') opts.noPlugins = true;
    else if (a === '--no-mcp') opts.noMcp = true;
    else if (a === '--no-agents') opts.noAgents = true;
    else if (a === '--install-tools') opts.installTools = true;
    else if (a === '--install-plugin') opts.installPlugin = true;
    else if (a === '--create-ssh-key') opts.createSshKey = true;
    else if (a === '--accept-host-keys') opts.acceptHostKeys = true;
    else if (a === '--resume') opts.resume = true;
    else if (a === '--worktrees') opts.worktrees = true;
    else if (a === '--merged') opts.merged = true;
    else if (a === '--cleanup') opts.cleanup = true;
    else if (a === '--ff-only') opts.ffOnly = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--task') opts.task = value('--task');
    else if (a === '--order') opts.order = value('--order', { noDash: true });
    else if (a === '--update-lock') opts.updateLock = true;
    else if (a === '--frozen') opts.frozen = true;
    else if (a === '--base') opts.base = value('--base');
    else if (a === '--locked-base') opts.lockedBase = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--no-start') opts.noStart = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--declared') opts.declared = true;
    else if (a === '--maintainer') opts.maintainer = true;
    else if (a === '--none') opts.none = true;
    else if (a === '--reset') opts.reset = true;
    else if (a === '--replace') opts.replace = true;
    else if (a === '--overwrite') opts.overwrite = true;
    else if (a === '--from') opts.from = value('--from');
    else if (a === '--out') opts.out = value('--out');
    else if (a === '--since') opts.since = value('--since', { noDash: true });
    else if (a === '--token-file') opts.tokenFile = value('--token-file');
    else if (a === '--header-json') opts.headerJson = true;
    else if (a === '--to') opts.to = value('--to');
    else if (a === '--mcp') opts.mcp = value('--mcp');
    else if (a === '--path') opts.path = value('--path');
    else if (a === '--in-domain') opts.inDomain = true;
    else if (a === '--source') opts.source = value('--source');
    else if (a === '--env-from') opts.envFrom = value('--env-from', { noDash: true });
    else if (a === '--team') opts.team = value('--team', { noDash: true });
    else if (a === '--mode') opts.mode = value('--mode', { noDash: true });
    else if (a === '--review') opts.review = true;
    else if (a === '--no-setup') opts.noSetup = true;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--minutes') opts.minutes = value('--minutes', { noDash: true });
    else if (a === '--wiki') opts.wiki = value('--wiki');
    else if (a === '--artifacts') opts.artifacts = value('--artifacts');
    else if (a === '--ref') opts.ref = value('--ref');
    else if (a === '--scope') opts.scope = value('--scope');
    else if (a === '--repo') (opts.repoFlags ||= []).push(value('--repo'));
    else if (a === '--parent') opts.parent = value('--parent');
    else if (a === '--state') opts.state = value('--state');
    else if (a === '--tree') opts.tree = true;
    else if (a === '-m' || a === '--message') opts.message = value('--message', { text: true });
    else if (a === '--title') opts.title = value('--title', { text: true });
    else if (a === '--body') opts.body = value('--body', { text: true });
    else if (a === '--reason') opts.reason = value('--reason', { text: true });
    else if (a === '--user') opts.user = value('--user', { noDash: true });
    else if (a === '--common') opts.common = true;
    else if (a === '--profile') opts.profile = value('--profile');
    else if (a === '--name') opts.name = value('--name');
    else if (a === '--set') (opts.set ||= []).push(value('--set'));
    else if (a === '--client') (opts.clients ||= []).push(value('--client', { noDash: true }));
    else if (a === '--status') opts.status = true;
    else if (a === '--api') opts.api = value('--api', { noDash: true });
    else if (a === '-h' || a === '--help') { const text = cmd ? commandHelp(cmd, opts.positionals[0]) : ''; if (text) process.stdout.write(text); else help(); return; }
    else if (a === '-v' || a === '--version') { console.log(`gojo ${VERSION}`); return; }
    else if (a.startsWith('-')) fail(`unknown option: ${a} (see gojo --help)`);
    else opts.positionals.push(a); // e.g. `gojo orca start`
  }

  invocation.options = opts;
  checkArity(cmd, opts, rest, commandHelp);
  if (opts.since && cmd !== 'metrics') fail('--since is only valid with gojo metrics');
  // --strict / GOJO_STRICT=1: actionable warnings exit 1 once the command's
  // safe work is done (finishStrict below). Only these commands take it, and
  // only they validate GOJO_STRICT, before any work starts; a process
  // environment value (even empty) wins over the install .env.
  const canonical = cmd ? findCommand(cmd)?.name : undefined;
  const strictCommand = STRICT_COMMANDS.includes(canonical);
  if (opts.strict && !strictCommand) fail('--strict is only valid with gojo new, setup, sync or doctor');
  if (opts.offline && canonical !== 'doctor') fail('--offline is only valid with gojo doctor');
  if (strictCommand) {
    opts.strict = strictRequested(opts, (name) => (Object.hasOwn(process.env, name) ? process.env[name] : readEnv()[name]));
  }
  if (opts.tokenFile && cmd !== 'mcp') fail('--token-file is only valid with gojo mcp');
  // `gojo mcp token` is Claude Code's headersHelper: it runs with a scrubbed
  // environment from any directory, and its stdout must be exactly one JSON
  // line, so it skips the workspace trust/registration/announce steps.
  const tokenHelper = cmd === 'mcp' && opts.positionals[0] === 'token';
  if (opts.headerJson && !tokenHelper) fail('--header-json is only valid with gojo mcp token');
  // `gojo console api <op>` is the gateway console's bridge: the engine runs it
  // with a fixed argv, JSON on stdin and only JSON on stdout, so it skips the
  // same workspace trust/registration/announce steps as the token helper.
  const consoleApi = cmd === 'console' && opts.positionals[0] === 'api';
  if (opts.api !== undefined && !consoleApi) fail('--api is only valid with gojo console api');
  const clientToggle = cmd === 'mcp' && ['enable', 'disable'].includes(opts.positionals[0]);
  if (opts.clients && !clientToggle) fail('--client is only valid with gojo mcp enable or disable');
  if (opts.clients) opts.clients = parseClientIds(opts.clients); // unknown ids fail here, before any work
  if (opts.status && !(cmd === 'mcp' && opts.positionals[0] === 'clients')) fail('--status is only valid with gojo mcp clients');
  if (opts.maintainer && cmd !== 'help') fail('--maintainer is only valid with gojo help');
  if (opts.draft && !(opts.apply && (cmd === 'finish' || (cmd === 'docs' && opts.positionals[0] === 'finish')))) fail('--draft is only valid with gojo finish --apply or gojo docs finish --apply');
  if (opts.source !== undefined && !(cmd === 'profile' && opts.positionals[0] === 'use')) fail('--source is only valid with gojo profile use');
  if (opts.commit && cmd !== 'sync') fail('--commit is only valid with gojo sync');
  if (opts.resume && cmd !== 'new') fail('--resume is only valid with gojo new');
  if (opts.home && cmd !== 'clone') fail('--home is only valid with gojo clone');
  if (opts.repos && !['init', 'start'].includes(cmd)) fail('--repos is only valid with gojo init or gojo start');
  if (opts.order && cmd !== 'start') fail('--order is only valid with gojo start');
  if (opts.docs && cmd !== 'start') fail('--docs is only valid with gojo start');
  if (opts.local && !(cmd === 'start' && opts.docs)) fail('--local is only valid with gojo start --docs');
  if (opts.scratch && !(cmd === 'docs' || (cmd === 'start' && opts.docs))) fail('--scratch is only valid with gojo docs or gojo start --docs');
  if (opts.noOpen && cmd !== 'docs') fail('--no-open is only valid with gojo docs');
  if (opts.exclude && !['docs', 'finish'].includes(cmd)) fail('--exclude is only valid with gojo docs finish or gojo finish');
  if (opts.remove && !(cmd === 'artifacts' && opts.positionals[0] === 'browse')) fail('--remove is only valid with gojo artifacts browse');
  if (opts.untrack && !(canonical === 'repo' && opts.positionals[0] === 'branch')) fail('--untrack is only valid with gojo repo branch');
  if (opts.title && cmd !== 'start') fail('--title is only valid with gojo start');
  if (opts.noSetup && cmd !== 'clone') fail('--no-setup is only valid with gojo clone');
  if (opts.installTools && !['setup', 'clone'].includes(cmd)) fail('--install-tools is only valid with gojo setup or clone');
  if (opts.installPlugin && !['setup', 'sync', 'clone'].includes(cmd)) fail('--install-plugin is only valid with gojo setup, sync or clone');
  if (opts.installPlugin && opts.noPlugins) fail('--install-plugin cannot be combined with --no-plugins');
  if (opts.acceptHostKeys && !['setup', 'clone', 'init', 'sync'].includes(cmd)) {
    fail('--accept-host-keys is only valid with gojo setup, clone, init or sync');
  }
  if (opts.createSshKey && !['setup', 'clone', 'init'].includes(cmd)) {
    fail('--create-ssh-key is only valid with gojo setup, clone or init');
  }
  if (opts.mode !== undefined && cmd !== 'trust') fail('--mode is only valid with gojo trust');
  if (opts.review && cmd !== 'clone') fail('--review is only valid with gojo clone');
  if (opts.quiet && cmd !== 'repo') fail('--quiet is only valid with gojo repo update');
  if (opts.minutes !== undefined && cmd !== 'autoupdate') fail('--minutes is only valid with gojo autoupdate on');
  // Scripts and CI: GOJO_TRUST=1 is --trust for gojo clone only (the one command whose input is a repository you chose to fetch).
  if (cmd === 'clone' && process.env.GOJO_TRUST === '1') opts.trust = true;
  if (opts.trust && !['new', 'init', 'clone', 'sync', 'setup'].includes(cmd)) {
    fail('--trust is only valid with gojo new, init, clone, sync or setup');
  }
  if (!tokenHelper && !consoleApi) {
    if (cmd && findCommand(cmd)) runTrustMigration(cmd);
    requireRegisteredWorkspace(cmd, opts);
    announceWorkspace(cmd, opts);
  }
  if (cmd === undefined) return bareHelp();
  const entry = findCommand(cmd); // aliases resolve to their command
  // A command in src/commands/ loads on use: the registry entry carries a
  // load(), so starting up only pays for the command being run.
  // Every command module loads on use; a module may export per-command
  // functions (wiki.mjs serves both wiki and artifacts) or a single run.
  const loaded = entry?.load ? await entry.load() : null;
  const handler = loaded && ((loaded[entry.name] || loaded.run)?.bind(loaded));
  if (!handler) fail(`unknown command: ${cmd} (see gojo --help)`);
  return handler(opts);
}

// A closed pipe (e.g. `gojo task list | head -1`) is a normal way to stop reading.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e) => { if (e?.code === 'EPIPE') process.exit(0); throw e; });
}
const reportFatal = (e) => {
  const { text, exitCode } = describeFatal(e, { debug: process.env.GOJO_DEBUG === '1' });
  // describeFatal returns plain text; the error prefix is colored here, so an
  // error thrown as a UserError is red exactly like one printed by fail().
  const colored = text && fatalText(text);
  if (colored) { try { process.stderr.write(`${colored}\n`); } catch { /* stderr closed */ } }
  process.exit(exitCode);
};
process.on('uncaughtException', reportFatal);
process.on('unhandledRejection', reportFatal);
installPendingRecoveryHint();
try {
  await main(process.argv.slice(2));
  // The one strict summary of this invocation, on stderr; it does nothing
  // unless strict was requested, and never after a hard failure set the exit code.
  finishStrict({ strict: invocation.options.strict === true });
} catch (e) {
  reportFatal(e);
}
