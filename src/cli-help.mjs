// The command registry: one entry per command, and every help screen is
// rendered from it. Top-level help lists groups with one-line summaries;
// `gojo <command> --help` prints usage, details and examples; `gojo help --all`
// (and docs/cli.md, generated from it) prints everything, internals included.
//
// Entry fields:
//   name       the command word (the dispatcher case)
//   group      a GROUPS title; omit for hidden entries
//   label      how the top-level row names it (default: name)
//   summary    a verb phrase that says what it does for the user, <= 58 chars
//   usage      public usage lines, without the leading "gojo "
//   internal   usage lines for plumbing; only in `help --all`
//   details    longer text for `gojo <command> --help`
//   examples   command lines shown under Examples
//   aliases    other words that run the same command
//   coveredBy  this entry shares the top-level row of that entry
//   topLevel   false: a real command left off the short list to keep it short;
//              it shows in its group in `help --all`
//   hidden     plumbing: not in top-level help; only in `help --all`
//   experimental  listed only under the Experimental group
//
// Rules a test enforces: top-level help stays under 50 lines and 80 columns,
// every dispatcher command has an entry (or is an alias of one), every entry
// has a summary, and every visible entry has an example.

export const GROUPS = [
  'Get started',
  'Daily work',
  'MCP servers',
  'Agents',
  'Workspace and machine',
  'Experimental (may change)',
];

export const COMMANDS = [
  // ── Get started ──────────────────────────────────────────────────────────
  {
    name: 'clone', group: 'Get started', label: 'clone <url>',
    summary: 'clone a team workspace and run the first sync',
    usage: ['clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]'],
    details: `Clones into ./<repo-name> of the current directory, or into dir, or
under the gojo directory (~/gojo) with --home. Registers the workspace and
runs the first sync. It becomes the default only when it is the first
workspace or with --default. Refused before anything is cloned: a non-empty
destination, a place inside another workspace, and a folder name already
registered for another path. Shared commands, hooks and MCPs it would run are
shown for review first (see gojo trust).`,
    examples: ['gojo clone git@host:team/workspace.git', 'gojo clone git@host:team/workspace.git --home'],
  },
  {
    name: 'new', group: 'Get started', label: 'new [name]',
    summary: 'create a new workspace',
    usage: [
      'new [name] [--team NAME] [--user NAME] [--wiki URL] [--artifacts URL]',
      '    [--env-from DIR] [--profile NAME] [--path DIR] [--default]',
      '    [--no-plugins] [--no-mcp] [--no-agents] [--trust]',
    ],
    details: `Creates ~/gojo/<name> (default ~/gojo/gojo, or --path), copies an
environment in (--env-from) or selects one (--profile), installs gojo's
skills, registers the workspace and runs the first sync. It becomes the
default when it is the first one or with --default. Asks for the wiki and
artifacts repositories when interactive. --no-mcp, --no-plugins and
--no-agents skip those parts of the first sync, as for gojo sync; --no-mcp
also skips Git bundle sources (fetch them later with gojo mcp bundle sync).`,
    examples: ['gojo new work --team acme --user alice', 'gojo new demo --env-from ~/envs/team'],
  },
  {
    name: 'init', group: 'Get started',
    summary: 'make the current directory a workspace',
    usage: ['init [--profile NAME] [--repos] [--team NAME] [--trust]'],
    internal: ['init <url>   deprecated: use gojo clone <url>'],
    details: `Writes domain.json for the directory you are in, registers it and runs
the first sync. The environment comes from --profile, else .gojo/profile,
else the single .gojo/profiles/<name>, else your default, else base. Git
checkouts already in the directory are listed; --repos declares them
(declared clones become read-only, and work moves to task worktrees). A
directory that has a domain.json is registered as it is. Refuses your home
directory and any place inside another workspace.`,
    examples: ['cd ~/projects/shop && gojo init', 'gojo init --profile team --repos'],
  },
  {
    name: 'doctor', group: 'Get started',
    summary: 'check the workspace and name the fix for each problem',
    usage: ['doctor [--json]'],
    details: `Validates the domain, the lock, repositories, hooks, MCP state and local
ignore rules. Exits 1 when a check fails. --json prints
{ok, failures, warnings, checks[{level, text}]}.`,
    examples: ['gojo doctor', 'gojo doctor --json'],
  },
  {
    name: 'status', group: 'Get started',
    summary: 'where you are, drift, worktrees, MCP health',
    usage: ['status [--json]'],
    details: `One call for an agent: the workspace, what the current directory is
(workspace root, read-only main clone, task worktree), lock and repository
drift, task worktrees, active tasks, MCP health, and whether CLAUDE.md and
the hooks are in place. Exits 1 outside a workspace.`,
    examples: ['gojo status', 'gojo status --json'],
  },
  {
    name: 'help',
    summary: 'show help for gojo or one command',
    usage: ['help [command]', 'help --all'],
    hidden: true,
    examples: ['gojo help worktree', 'gojo help --all'],
  },

  // ── Daily work ───────────────────────────────────────────────────────────
  {
    name: 'worktree', group: 'Daily work',
    summary: 'create, list and remove task worktrees',
    usage: [
      'worktree create <group> <repo> <task> [--base REF] [--locked-base] [--herdr [--no-focus]]',
      'worktree create artifacts|wiki <task> [--base REF] [--herdr [--no-focus]]',
      'worktree list [--json]',
      'worktree remove <group> <repo> <task> [--force]',
      'worktree prune [--merged] [--apply] [--json]',
      'worktree path <group> <repo> <task>',
      'worktree whoami [--json|--shell]',
    ],
    internal: [
      'worktree context-path <group> <repo> <task>   local notes directory of a worktree',
      'worktree guard <group> <repo> <git-args...>   allow or deny a Git command in a main clone (used by hooks)',
    ],
    details: `Main clones in repos/ stay read-only; all edits happen in task worktrees.
create branches from the policy base (--base to override, --locked-base for
the commit the lock pins). remove refuses uncommitted or unpushed work
without --force and keeps the notes. prune forgets vanished worktrees;
--merged lists, and with --apply removes, clean worktrees whose commits all
reached their base. list shows each worktree's agent name (<repo>/<task>).`,
    examples: ['gojo worktree create shop api 123-add-coupon', 'cd "$(gojo worktree path shop api 123-add-coupon)"'],
  },
  {
    name: 'repo', group: 'Daily work', aliases: ['repos'],
    summary: 'declare, list and update repositories',
    usage: [
      'repo list [--json]',
      'repo add <url|group/repo> [--ref BRANCH] [--path PATH] [--group G]',
      'repo remove <path|group/repo> [--force]',
      'repo update [group/repo] [--ff-only] [--json]',
    ],
    details: `add declares a repository in domain.json without cloning it; the path
comes from the URL and the branch is develop, else master, else main. remove
drops the declaration and leaves the clone on disk (--force skips the
dirty-clone check). update fetches and fast-forwards each main clone's
declared branch only; anything it cannot move is reported and exits 1.
After add, remove or update, run gojo sync --update-lock.`,
    examples: ['gojo repo add git@host:shop/api.git', 'gojo repo update --json'],
  },
  {
    name: 'sync', group: 'Daily work',
    summary: 'apply domain.json (--update-lock records new commits)',
    usage: ['sync [--update-lock|--frozen] [--no-plugins] [--no-mcp] [--no-agents] [--trust]'],
    details: `Reconciles the workspace with domain.json: clones, submodules, skills,
hooks, the managed CLAUDE.md section and MCP clients. --update-lock records
the current commits; --frozen fails instead of changing the lock. --no-mcp
skips the gateway, client registration and Git bundle sources (fetch them
later with gojo mcp bundle sync); --no-plugins skips APM and profile
plugins; --no-agents skips CLAUDE.md and hooks.`,
    examples: ['gojo sync', 'gojo sync --update-lock'],
  },
  {
    name: 'trust', group: 'Daily work',
    summary: 'review shared commands, hooks and MCPs before they run',
    usage: ['trust [--show|--revoke] [--json] [--workspace DIR]'],
    details: `A shared workspace can make gojo run checks, plugins, hooks and MCP
servers on your machine. gojo shows them and asks first; the answer is kept
per machine and asked again when something new arrives. --show lists what
would run, bare trust records it, --revoke forgets it. Without a terminal an
untrusted workspace fails closed. --trust on new, init, clone, sync and
configure records trust for that run; -y never implies it.`,
    examples: ['gojo trust --show', 'gojo trust'],
  },

  // ── MCP servers ──────────────────────────────────────────────────────────
  {
    name: 'mcp', group: 'MCP servers',
    summary: 'run the local gateway and register clients',
    usage: [
      'mcp up|down|restart|status',
      'mcp clients',
      'mcp use [name...]|--all|--none|--reset',
      'mcp check [name...]',
      'mcp logs [-f]',
      'mcp bundle add <file.mcpb> [--name ROUTE] [--set key=value]... [--replace]',
      'mcp bundle list|inspect <file>|remove <route>|sync',
    ],
    internal: ['mcp import --from <file> [--overwrite]   import gateway credentials into ~/.gojo.json'],
    details: `up runs the gateway on this machine; it serves only the routes this
workspace selects, with only their credentials. clients registers the
declared MCPs in Claude Code, Cursor and Claude Desktop without starting the
gateway. use chooses which declared MCPs this machine enables (bare on a
terminal to pick interactively). check runs an initialize handshake.
bundle manages MCP Bundles (.mcpb) pinned by sha256.`,
    examples: ['gojo mcp status', 'gojo mcp use github jira'],
  },
  {
    name: 'mcps', group: 'MCP servers', label: 'mcps', topLevel: false,
    summary: 'list MCPs available, needed and configured here',
    usage: ['mcps [available|needed|configured|missing] [--json]'],
    examples: ['gojo mcps', 'gojo mcps missing'],
  },
  {
    name: 'add-mcp', group: 'MCP servers', label: 'add-mcp <name>',
    summary: 'enable an MCP here and store its credentials',
    usage: ['add-mcp <name> [--no-start]'],
    details: `Marks the route needed by this workspace, asks for its credentials and
stores them outside the workspace (mode 0600), registers clients and starts
the gateway (--no-start skips that). Non-interactive: put the credential
names in the environment, e.g. TOKEN=... gojo add-mcp <name> --no-start.
The workspace must already be trusted.`,
    examples: ['gojo add-mcp github', 'GITHUB_TOKEN=... gojo add-mcp github --no-start'],
  },

  // ── Agents ───────────────────────────────────────────────────────────────
  {
    name: 'skills', group: 'Agents',
    summary: "install gojo's Claude Code skills",
    usage: ['skills [list]', 'skills install [--scope user|workspace|directory] [name...]'],
    details: `gojo-setup installs into the Claude config home; the gojo-* workspace
skills install into the current workspace (--scope workspace) or the gojo
directory ~/gojo (--scope directory), never the config home.`,
    examples: ['gojo skills list', 'gojo skills install'],
  },
  {
    name: 'hooks', group: 'Agents',
    summary: 'install the main-clone and credential guards',
    usage: ['hooks [status]|install|uninstall [--scope workspace|user]'],
    details: `Claude Code hooks: session context at start, a guard that blocks edits,
writes and git writes in main clones and reads of the credential store, and
a reminder to update task notes. sync installs them for the workspace;
--scope user also covers sessions started inside a repository checkout.
gojo doctor fails when an installed hook cannot run.`,
    examples: ['gojo hooks status', 'gojo hooks install --scope user'],
  },
  {
    name: 'agents-md', group: 'Agents',
    summary: 'refresh the gojo section of CLAUDE.md',
    usage: ['agents-md [--check]'],
    details: `Writes the managed gojo section of the workspace CLAUDE.md (and AGENTS.md
when present) from domain.json. sync does it too unless --no-agents.
--check only reports a stale section.`,
    examples: ['gojo agents-md', 'gojo agents-md --check'],
  },
  {
    name: 'shell-init', group: 'Agents', label: 'shell-init', topLevel: false,
    summary: 'add the opt-in claude shell function',
    usage: ['shell-init [zsh|bash]'],
    details: `Prints a claude function that exports GOJO_AGENT and warns in read-only
main clones; with GOJO_HERDR=1 and herdr installed, a worktree opens in
herdr. Add eval "$(gojo shell-init zsh)" to your rc file.`,
    examples: ['eval "$(gojo shell-init zsh)"'],
  },
  {
    name: 'hook', hidden: true,
    summary: 'the handler Claude Code hooks call',
    internal: ['hook session-start|pre-tool-use|stop   event JSON on stdin; called by Claude Code, not by you'],
  },

  // ── Workspace and machine ────────────────────────────────────────────────
  {
    name: 'workspaces', group: 'Workspace and machine', aliases: ['workspace'],
    summary: 'list and switch workspaces',
    usage: ['workspaces [list]', 'workspaces use <name|path>', 'workspaces add <name> <path>', 'workspaces remove <name|path>'],
    details: `use switches the default workspace. add registers an existing workspace
without switching. remove forgets an inactive workspace and never deletes
its files. Inside a workspace, commands use that workspace regardless of the
default.`,
    examples: ['gojo workspaces', 'gojo workspaces use team'],
  },
  {
    name: 'configure', group: 'Workspace and machine', aliases: ['setup', 'boot'],
    summary: 'run environment checks and required plugins',
    usage: ['configure [--profile NAME] [--git-ssh URL] [-y] [--no-mcp] [--trust]'],
    details: `Prepares this machine for the workspace: selects and verifies the
environment, runs its declared checks, syncs mandatory plugins and
registers MCP clients. Optional tools are never prompted for.`,
    examples: ['gojo configure -y', 'gojo configure --no-mcp'],
  },
  {
    name: 'plugins', group: 'Workspace and machine', topLevel: false,
    summary: 'install the required APM plugins into Claude',
    usage: ['plugins [status|sync]'],
    examples: ['gojo plugins status', 'gojo plugins sync'],
  },
  {
    name: 'profile', group: 'Workspace and machine',
    summary: 'manage environments',
    usage: ['profile list', 'profile create <name> [--from NAME] [--in-domain] [--path DIR]', 'profile validate <name>', 'profile use <name>'],
    details: `Environments come from the workspace (.gojo/profiles/<name>, several per
workspace), the ones bundled with gojo, your home (~/.gojo/profiles) or Git.
use switches the workspace to another one.`,
    examples: ['gojo profile list', 'gojo profile create team --from base --in-domain'],
  },
  {
    name: 'settings', group: 'Workspace and machine',
    summary: 'show or set machine defaults',
    usage: ['settings [show]', 'settings set defaultProfile|username|workspace <value>'],
    details: `Machine defaults live in ~/.gojo/settings.json. username names your
<user>/<os> branch and is never shared.`,
    examples: ['gojo settings', 'gojo settings set username alice'],
  },
  {
    name: 'branch', group: 'Workspace and machine',
    summary: 'switch between team and personal branches',
    usage: ['branch [--team NAME] [--user NAME]', 'branch --common'],
    details: `Creates or switches to <username>/<os>, or back to the shared team branch
with --common. Never commits or pushes.`,
    examples: ['gojo branch', 'gojo branch --common'],
  },
  {
    name: 'identity', group: 'Workspace and machine', topLevel: false,
    summary: 'show your username and branch names',
    usage: ['identity [--user NAME]'],
    examples: ['gojo identity'],
  },
  {
    name: 'env', group: 'Workspace and machine', label: 'env, run',
    summary: 'list credential names; run a command with them',
    usage: ['env [--export]'],
    details: 'Lists stored credential names. --export prints export lines with the values.',
    examples: ['gojo env', 'eval "$(gojo env --export)"'],
  },
  {
    name: 'run', group: 'Workspace and machine', coveredBy: 'env',
    summary: 'run a command with stored credentials in its environment',
    usage: ['run <command...>'],
    examples: ['gojo run terraform plan'],
  },

  // ── Experimental ─────────────────────────────────────────────────────────
  {
    name: 'task', group: 'Experimental (may change)', aliases: ['tasks'], experimental: true,
    summary: 'track tasks across repositories',
    usage: [
      'task add <title> [--scope user|mine|workspace|repo] [--repo group/repo] [--parent ID] [--body TEXT]',
      'task list [--all] [--scope S] [--repo group/repo] [--state S] [--tree] [--json]',
      'task show|init|block|unblock|drop <id> [--reason TEXT]',
      'task start <id> [--repo group/repo]... [--worktrees] [--branch NAME] [--base REF]',
      'task done <id> [--cleanup]',
      'task status <id> [--json]',
      'task note <id> <text>',
      'task move <id> <state>',
      'task share <id>',
      'task save [-m MSG] [--push]',
      'task land [--push]',
      'task repo [show|set <url> [--ref BRANCH]|unset]',
    ],
    details: `States: in-discovery -> initialized -> working -> completed, plus blocked
and dropped. Tiers: user (~/gojo/tasks), mine (your user branch), workspace
(team branch), repo (the tasks repository, laid out by repo). start creates
one worktree per repository on one branch; done --cleanup removes the
task's clean, pushed worktrees.`,
    examples: ['gojo task add "Add coupon codes" --scope workspace', 'gojo task start 12 --repo shop/api --worktrees'],
  },
  {
    name: 'publish', group: 'Experimental (may change)', experimental: true,
    summary: 'share the workspace as a Git superproject',
    usage: ['publish [--origin URL] [--branch NAME] [--apply] [--push] [--json]'],
    details: `Declared repositories become submodule gitlinks. A dry run by default;
--apply commits locally, --push also pushes. Never forces and never pushes
the child repositories. Run gojo sync --update-lock first.`,
    examples: ['gojo publish', 'gojo publish --origin git@host:team/workspace.git --push'],
  },
  {
    name: 'wiki', group: 'Experimental (may change)', label: 'wiki, artifacts', experimental: true,
    summary: 'shared docs and output repositories',
    usage: ['wiki [show|set <url> [--ref BRANCH]|unset]'],
    details: `The Markdown-only, human-first wiki: a folder in the workspace, or its
own repository (cloned and locked; set looks for a wiki branch).`,
    examples: ['gojo wiki show', 'gojo wiki set git@host:team/wiki.git'],
  },
  {
    name: 'artifacts', group: 'Experimental (may change)', coveredBy: 'wiki', experimental: true,
    summary: 'share HTML and Markdown outputs through a repository',
    usage: ['artifacts [show|set <url> [--ref BRANCH]|unset]'],
    details: 'Without a repository, artifacts stay local to this machine and may be lost.',
    examples: ['gojo artifacts set git@host:team/artifacts.git'],
  },
  {
    name: 'foreach', group: 'Experimental (may change)', experimental: true,
    summary: 'run a command in each worktree of a task',
    usage: ['foreach [--task T] [--repo group/repo]... [--json] -- <command...>'],
    details: `Without --task it runs in every main clone, where only read-only git is
allowed. Exits 1 when any run fails.`,
    examples: ['gojo foreach --task 12 -- git status --short'],
  },
  {
    name: 'herdr', group: 'Experimental (may change)', experimental: true,
    summary: 'open repositories and tasks in herdr',
    usage: ['herdr [install]', 'herdr sync [--recreate] [--json]', 'herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]'],
    details: `One herdr space per cloned, declared repository, and a tab per task
worktree. open never clones or creates worktrees. install uses Homebrew on
macOS.`,
    examples: ['gojo herdr sync', 'gojo herdr open shop api 123-add-coupon'],
  },
  {
    name: 'orca', hidden: true, experimental: true,
    summary: 'manage the optional Orca server',
    usage: ['orca install|start|stop|status'],
  },
];

const COLUMN = 21; // summaries start here in the top-level list

const byName = new Map(COMMANDS.map((c) => [c.name, c]));
const aliasOf = new Map(COMMANDS.flatMap((c) => (c.aliases || []).map((a) => [a, c.name])));

/** The registry entry for a command word or alias, or null. */
export function findCommand(word) {
  return byName.get(word) || byName.get(aliasOf.get(word)) || null;
}

/** Every word the dispatcher may receive: names and aliases. */
export function commandWords() {
  return [...byName.keys(), ...aliasOf.keys()];
}

function row(label, summary) {
  const pad = Math.max(1, COLUMN - 2 - label.length);
  return `  ${label}${' '.repeat(pad)}${summary}`;
}

/** Rows of one group, in registry order; entries covered by another share its row. */
function groupRows(group) {
  return COMMANDS.filter((c) => c.group === group && !c.hidden && !c.coveredBy && c.topLevel !== false).map((c) => row(c.label || c.name, c.summary));
}

export function renderGroups(groups = GROUPS) {
  const out = [];
  for (const group of groups) {
    out.push(group, ...groupRows(group), '');
  }
  return out;
}

const HEADER = ['gojo — the multi-repo workspace for coding agents', '', 'Usage: gojo <command> [options]', ''];
const FOOTER = [
  "Run 'gojo <command> --help' for options, 'gojo help --all' for everything.",
  'New here? docs/onboarding.md',
];

/** The short help: every group with one line per command. */
export function topLevelHelp() {
  return `${[...HEADER, ...renderGroups(), ...FOOTER].join('\n')}\n`;
}

/** Bare `gojo` inside a workspace: a status summary, then the two everyday groups. */
export function workspaceHelp(summaryLines) {
  return `${[...summaryLines, '', ...renderGroups(GROUPS.slice(0, 2)),
    "More: 'gojo help' lists every command; 'gojo <command> --help' shows options."].join('\n')}\n`;
}

/**
 * Break a usage line longer than width before an option ("[--x" or "--x"),
 * continuing under the first argument so every help screen fits 80 columns.
 */
export function wrapUsage(line, width = 76) {
  if (line.length <= width) return [line];
  const lead = /^(\s*\S+\s+\S+\s+)/.exec(line)?.[1].length || 4;
  const words = line.trim().split(' ');
  const lines = [];
  let current = line.slice(0, line.length - line.trimStart().length);
  let depth = 0; // only break between top-level options, never inside [--a [--b]]
  for (const word of words) {
    const fresh = current.trim() === '';
    if (!fresh && depth === 0 && current.length + 1 + word.length > width && /^\[?-/.test(word)) {
      lines.push(current);
      current = `${' '.repeat(lead)}${word}`;
    } else current = fresh ? `${current}${word}` : `${current} ${word}`;
    depth += (word.match(/\[/g) || []).length - (word.match(/\]/g) || []).length;
  }
  lines.push(current);
  return lines;
}

function indent(text, by = '  ') {
  return text.split('\n').map((line) => (line ? `${by}${line}` : line)).join('\n');
}

/**
 * `gojo <command> --help`, optionally narrowed to one subcommand's usage
 * lines. With all, internal usage lines are included too.
 */
export function commandHelp(word, { sub = '', all = false } = {}) {
  const c = findCommand(word);
  if (!c) return '';
  let usage = (c.usage || []).map((u) => (u.startsWith(' ') ? `     ${u}` : `gojo ${u}`));
  // An internal line is "usage   what it is for"; the note goes on its own line.
  const internal = (c.internal || []).flatMap((u) => {
    const [use, note] = u.split(/\s{3,}/);
    return note ? [`gojo ${use}`, `    ${note}`] : [`gojo ${use}`];
  });
  if (sub && !all) {
    const narrowed = usage.filter((u) => u.split(/\s+/)[2]?.split('|').includes(sub) || u.split(/\s+/)[2] === `[${sub}]`);
    if (narrowed.length) usage = narrowed;
  }
  const out = [`gojo ${c.name} — ${c.summary}`, ...(c.experimental ? ['Experimental: options and output may change.'] : []), ''];
  if (usage.length) out.push('Usage:', indent(usage.flatMap((u) => wrapUsage(u)).join('\n')), '');
  if (internal.length && (all || c.hidden)) out.push(c.hidden ? 'Usage (internal):' : 'Internal:', indent(internal.join('\n')), '');
  if (c.details) out.push(c.details, '');
  let examples = c.examples || [];
  if (sub && !all) {
    const narrowed = examples.filter((ex) => new RegExp(`gojo ${c.name} ${sub}\\b`).test(ex));
    if (narrowed.length) examples = narrowed;
  }
  if (examples.length) out.push('Examples:', indent(examples.join('\n')), '');
  if (c.aliases?.length) out.push(`Also runs as: ${c.aliases.map((a) => `gojo ${a}`).join(', ')}`, '');
  while (out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n`;
}

/** `gojo help --all`: every command in full, grouped, internals included, then the environment. */
export function fullHelp(environmentText = '') {
  const out = [...HEADER];
  const ordered = [...GROUPS.map((g) => COMMANDS.filter((c) => c.group === g)), COMMANDS.filter((c) => !c.group)];
  const titles = [...GROUPS, 'Internal'];
  ordered.forEach((entries, i) => {
    if (!entries.length) return;
    out.push(`== ${titles[i]}`, '');
    for (const c of entries) out.push(commandHelp(c.name, { all: true }).trimEnd(), '');
  });
  if (environmentText) out.push('== Environment', '', environmentText.trimEnd(), '');
  return `${out.join('\n').trimEnd()}\n`;
}

function codeBlock(lines) { return ['```', ...lines, '```']; }

/** docs/cli.md: the same registry as Markdown (tools/cli-docs.mjs writes it; a test checks it is current). */
export function markdownHelp() {
  const out = [
    '# gojo command reference', '',
    '<!-- Generated from src/cli-help.mjs by `node tools/cli-docs.mjs`; do not edit by hand. -->', '',
    'Run `gojo <command> --help` for one command, `gojo help --all` for everything',
    'including the environment variables gojo reads.', '',
  ];
  const sections = [...GROUPS.map((g) => [g, COMMANDS.filter((c) => c.group === g)]), ['Internal', COMMANDS.filter((c) => !c.group)]];
  for (const [title, entries] of sections) {
    if (!entries.length) continue;
    out.push(`## ${title}`, '');
    for (const c of entries) {
      // commandHelp's first line is the title and its second is blank; the rest is the body.
      const [title, , ...body] = commandHelp(c.name, { all: true }).trimEnd().split('\n');
      out.push(`### gojo ${c.name}`, '', title.replace(/^gojo \S+ — /, ''), '', ...codeBlock(body), '');
    }
  }
  return `${out.join('\n').trimEnd()}\n`;
}
