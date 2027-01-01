// The command registry: one entry per command. The help screens
// (src/cli-help.mjs), argument-count checks and dispatch (gojo.mjs) all read it.
//
// Entry fields:
//   name       the command word; aliases resolve to it
//   arity      positionals after the command word: a number, Infinity
//              (variable), or { subcommand: rule } nested the same way. An
//              unknown subcommand is not checked here: the command's own
//              "unknown ... subcommand" error stays the single source of truth.
//   group      a GROUPS title; omit for hidden entries
//   audience   'maintainer': only in help --maintainer and help --all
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
    load: () => import('./clone.mjs'),
    arity: 2,
    summary: 'clone a team workspace and set this machine up for it',
    usage: ['clone <git-url> [dir] [--name NAME] [--team NAME] [--user NAME] [--profile NAME] [--branch NAME] [--create-ssh-key] [--accept-host-keys] [--default] [--review] [--trust] [--no-setup] [--install-tools] [--install-plugin]'],
    internal: ['clone --home  deprecated: the gojo home is now the default'],
    details: `Asks for the team name first (--team skips the question): the team is the
shared branch and, unless you give a directory, the workspace directory, so
<gojo home>/<organization>/<team> is cloned (--name gives the folder another
name) and only that branch is fetched. The organization comes from the team's
environment; one that names none uses its own name. Without a terminal
the repository name and the repository's own branch are used
(unless --team is passed). The gojo home is ~/gojo; change it with
gojo settings set defaultGojoHome. Registers the workspace, runs the first
sync and reports the environment it detected there. For an SSH URL it first
checks the key: GitHub and Azure DevOps each get a block in ~/.ssh/config that
offers each host only its own key. An existing key is reused (the provider's
own ~/.ssh/id_ed25519_github or ~/.ssh/id_rsa_azure_devops, a key your config
already names, or ~/.ssh/id_ed25519 / ~/.ssh/id_rsa); only when none fits is a
new key created, of the type the environment's ssh policy asks for
(--profile, else your default). It asks on a terminal
before creating a key, adding a host key to ~/.ssh/known_hosts or editing
~/.ssh/config (--create-ssh-key and --accept-host-keys answer yes;
-y does not, and no key is created without a terminal) and prints the public
key to register. A host that rejects your key
stops the clone before anything is fetched. It becomes the default only when
it is the first workspace or with
--default. Refused before anything is cloned: a non-empty destination, a
place inside another workspace, and a folder name already registered for
another path.

The clone is the consent. A short summary of what the workspace will do
(tools, MCP servers, hooks, test commands) is shown with "Continue? [Y/n]";
Enter accepts. --review shows every command and defaults to no. --trust, or
GOJO_TRUST=1 in the environment, answers yes for scripts and CI; without a
terminal and without one of them the clone stops before anything runs. -y
never answers it. An accepted clone follows its team branch afterwards: later
changes merged there are accepted without asking (gojo trust --mode strict
undoes that; see gojo trust).

Then it continues into gojo setup in the same process, so one command takes
a fresh machine to a working workspace. On a terminal it asks one question:
"install N missing tools (a, b) and the gojo Claude Code plugin? [Y/n]"
(only the parts that apply), plus the SSH key question when no usable key
exists. --install-tools and --install-plugin answer it for scripts; -y never
installs anything. --no-setup stops after the clone, as before. It ends with
the line to start work:
  ready: cd <workspace> && gojo start <work-item> --repos <group/repo,...>
Without a terminal nothing is installed; the missing tools are listed
instead (gojo setup --install-tools installs them).`,
    examples: ['gojo clone git@host:team/workspace.git', 'gojo clone git@host:team/workspace.git ~/gojo1'],
  },
  {
    name: 'new', group: 'Get started', label: 'new [name]',
    load: () => import('./new.mjs'),
    arity: 1,
    summary: 'create a new workspace',
    usage: [
      'new [name] [--team NAME] [--user NAME] [--wiki URL] [--artifacts URL]',
      '    [--env-from DIR] [--profile NAME] [--path DIR] [--default]',
      '    [--no-plugins] [--no-mcp] [--no-agents] [--trust] [--strict]',
      'new --resume [--path DIR]',
    ],
    details: `Creates <gojo home>/<organization>/<name> (without a name the team's, else
gojo; --path chooses the place), copies an environment in (--env-from) or
selects one (--profile), installs gojo's
skills, registers the workspace and runs the first sync. It becomes the
default when it is the first one or with --default. Asks for the wiki and
artifacts repositories when interactive. --no-mcp, --no-plugins and
--no-agents skip those parts of the first sync, as for gojo sync; --no-mcp
also skips Git bundle sources (fetch them later with gojo mcp bundle sync).
--strict (or GOJO_STRICT=1) exits 1 when an actionable warning was printed,
after the workspace is ready; local-file provenance notices never count.`,
    examples: ['gojo new work --team acme --user alice', 'gojo new demo --env-from ~/envs/team'],
  },
  {
    name: 'init', group: 'Get started',
    load: () => import('./init.mjs'),
    arity: 1,
    summary: 'make the current directory a workspace',
    usage: ['init [--profile NAME] [--repos] [--team NAME] [--user NAME] [--create-ssh-key] [--accept-host-keys] [--trust]'],
    internal: ['init <url>   deprecated: use gojo clone <url>'],
    details: `Writes domain.json for the directory you are in, registers it and runs
the first sync. Asks for the team name when the directory does not name one
(--team skips the question): it is the shared branch gojo creates and
selects. The environment comes from --profile, else .gojo/profile,
else the single .gojo/profiles/<name>, else your default, else base. Git
checkouts already in the directory are listed; --repos declares them
(declared clones become read-only, and work moves to task worktrees). A
directory that has a domain.json is registered as it is. When the declared
remotes need an SSH key this machine lacks, it offers on a terminal to create
one per Git provider (GitHub: ~/.ssh/id_ed25519_github, Azure DevOps:
~/.ssh/id_rsa_azure_devops) - or to reuse a key you already have - and to add
~/.ssh/config entries so each host is offered only its key
(--create-ssh-key answers yes; -y does not, and no key is created without a
terminal). Refuses your home directory and any place inside another workspace.`,
    examples: ['cd ~/projects/shop && gojo init', 'gojo init --profile team --repos'],
  },
  {
    name: 'doctor', group: 'Get started',
    load: () => import('./doctor.mjs'),
    arity: 0,
    summary: 'check the workspace and name the fix for each problem',
    usage: ['doctor [--json] [--offline] [--strict]'],
    details: `Validates the domain, the lock, repositories, hooks, MCP state and local
ignore rules. Exits 1 when a check fails. --offline runs only the local
checks and lists each check that needs the network (SSH access, a Git
profile that is not cached) as SKIP. --strict (or GOJO_STRICT=1) also exits 1
on a WARN row. --json prints {ok, failures, warnings, skipped,
checks[{level, text}], strict{enabled, warnings}}.`,
    examples: ['gojo doctor', 'gojo doctor --json', 'gojo doctor --offline'],
  },
  {
    name: 'status', group: 'Get started',
    load: () => import('./status.mjs'),
    arity: 0,
    summary: 'where you are, drift, worktrees, MCP health',
    usage: ['status [--json]'],
    details: `One call for an agent: the workspace, what the current directory is
(workspace root, read-only main clone, task worktree), lock and repository
drift, task worktrees, active tasks, MCP health, and whether CLAUDE.md and
the hooks are in place. An unfinished gojo new shows as "setup: INCOMPLETE"
with the exact --resume command to run (JSON: setup {complete, resume}).
Exits 1 outside a workspace.`,
    examples: ['gojo status', 'gojo status --json'],
  },
  {
    name: 'help',
    load: () => import('./help.mjs'),
    arity: 2,
    summary: 'show help for gojo or one command',
    usage: ['help [command]', 'help --all|--maintainer'],
    hidden: true,
    examples: ['gojo help worktree', 'gojo help --all'],
  },

  // ── Daily work ───────────────────────────────────────────────────────────
  {
    name: 'start', group: 'Daily work',
    load: () => import('./start.mjs'),
    arity: 1,
    summary: 'begin a task across several repositories at once',
    usage: ['start <work-item> [--repos group/repo,...] [--branch NAME] [--base REF] [--locked-base] [--order LIST] [--docs [--scratch | --local]] [--title TEXT | -m TEXT] [--json]'],
    details: `One command per task: for each repository --repos names, it
creates a task worktree on one shared branch (named after the work item,
or --branch), records the task and prints the merge order and a launch line
that opens the siblings alongside the first worktree. Each worktree starts
from the branch domain.json declares for its repository, and its pull request
targets that branch; --base REF overrides both. ADO-123 or AB#123 link to
Azure DevOps, owner/repo#123 or #123 to a GitHub issue, anything else is just
a name. Everything is checked first; a failure rolls back what this run
created and writes no record, so re-running starts cleanly and only adds what
is missing. --order restates the merge order of the given repositories.
--title TEXT (or -m TEXT) names the task; without one, an Azure Boards or
GitHub work item's own title is read with az or gh when they are installed and
signed in (a failure is silent; GOJO_TITLE_LOOKUP=0 turns it off).
--docs starts a docs session with this name instead (see gojo docs).
--docs --local edits the personal docs in gojo-docs/ on each clone's local
gojo branch (gojo repo branch).
Legacy: gojo task start --worktrees does the same one task at a time.`,
    examples: ['gojo start ADO-1234 --repos shop/schema,shop/producer,shop/consumer', 'gojo start 1281-fix-login --repos shop/api --branch fix-login'],
  },
  {
    name: 'finish', group: 'Daily work',
    load: () => import('./finish.mjs'),
    arity: 1,
    summary: 'preview, push and open linked PRs for a cross-repo task',
    usage: ['finish <task> [--apply [--draft] | --cleanup] [--exclude GLOB] [--json]'],
    details: `Preflight for a task created by gojo start. Without --apply it is
read-only: it resolves the record and merge order, then reports each
worktree's branch, uncommitted changes, commits ahead of its base, upstream
and unpushed commits, existing pull requests and the exact next actions.
GitHub and Azure DevOps PR lookups use gh or az read-only; a missing tool or
failed lookup is a blocker when work needs shipping. Tests are reported as
not run. Exits 1 when the plan is blocked.

--apply re-checks the plan, runs every declared repository test before the
first push, then pushes each recorded branch to origin and opens one linked
PR per repository for the recorded base branch. Reviewers declared on each
repository are requested. Multi-repo PRs start as drafts until every sibling
exists; --draft leaves them as drafts. PR descriptions name the merge order,
changes, tests and every sibling PR. Progress and links are written into the
task record after each repository. It never force-pushes, merges, removes a
worktree or edits a main clone, and it refuses a blocked, dirty or diverged
plan.

A docs session (gojo docs) is finished the same way, with one pull request
against the workspace repository. A local docs task (gojo start --docs
--local) is different: --apply puts its gojo-docs/ changes on each clone's
local gojo branch as one commit. Nothing is pushed.

--cleanup runs after the PRs are merged. For each repository whose PR is
merged at the worktree's current commit it removes the clean, fully pushed
worktree and its local branch when the provider confirms the merge (including a
squash merge), records that, and marks the task finished once every
repository is done. Open, unknown, dirty or unmerged
repositories are kept and reported (exit 1). Notes, remote branches and main
clones are never touched. Legacy gojo task IDs are not supported.`,
    examples: ['gojo finish ADO-1234', 'gojo finish ADO-1234 --apply', 'gojo finish ADO-1234 --cleanup', 'gojo finish ADO-1234 --json'],
  },
  {
    name: 'docs', group: 'Daily work',
    load: () => import('./docs.mjs'),
    arity: { '*': 1, list: 0, finish: 1, view: 1 },
    summary: 'write shared docs about a repository, sent as one PR',
    usage: [
      'docs <group/repo>[,...] [--name NAME] [--scratch] [--no-open]',
      'docs list [--json]',
      'docs finish [group/repo|name] [--apply [--draft] [-y] | --cleanup] [--exclude GLOB] [--json]',
      'docs view [group/repo]',
    ],
    details: `Docs about a repository live in the workspace repository, in
<context>/repos/<group>/<repo>/, so the whole team shares them and the product
repository is never touched. gojo docs shop/api starts a session, or resumes
the open one, and opens Claude in the repository's read-only code with the
docs folder attached. A skill that writes docs/ARCHITECTURE.md there is told
to write the same file in the docs folder instead. Several repositories,
separated by commas, share one session and one pull request.

--scratch reads the code in a throwaway worktree where writing is allowed;
finish lists the Markdown and Mermaid files written there and, with --apply,
copies them into the docs folder first (--exclude GLOB leaves some out). It is
never pushed. --no-open prints the command that opens Claude; so does a run
without a terminal.

finish shows what would be sent. --apply checks the files, commits them,
merges what teammates pushed to the session's branch (never by force), pushes
the branch of the workspace repository and opens a pull request against the
team branch. On a conflict it names the files: edit them, then run the same
command again. Of a picture, or a file one side deleted, it sends the version
in the folder only with -y; an agent asks the user first. --cleanup removes
the worktrees after the merge; docs that Git ignores keep the worktree, and
--cleanup --exclude GLOB drops them. Only Markdown, Mermaid, SVG and PNG files
are allowed.
view opens the docs in the gateway console, with the drafts of open sessions.`,
    examples: ['gojo docs shop/api', 'gojo docs shop/api,shop/web', 'gojo docs finish shop/api --apply'],
  },
  {
    name: 'context', group: 'Workspace and machine', topLevel: false,
    load: () => import('./context.mjs'),
    arity: { check: 0, update: 0 },
    summary: 'show the context layers that apply here, or check them',
    usage: ['context [--json]', 'context check [--json]', 'context update'],
    details: `Lists each layer of context for the current directory and where it is: the
organization's, the workspace's, the docs about this repository, the notes of
this task, artifacts and the wiki. check validates the shared context folder:
file types and sizes, folders for repositories domain.json does not declare,
and links between the files. It exits 1 when something is wrong. A file of
another type that Git already tracks is only a warning, except below repos/.
update writes repos.md, the list of repositories, from domain.json; gojo repo
add and remove do it too. A workspace that still uses docs/ gets the file only
after its first gojo context update.`,
    examples: ['gojo context', 'gojo context check', 'gojo context update'],
  },
  {
    name: 'worktree', group: 'Daily work',
    load: () => import('./worktree.mjs'),
    arity: { list: 0, whoami: 0, path: 3, 'context-path': 3, create: 3, remove: 3, prune: 0 },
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
create starts from the branch domain.json declares for the repository (ref);
the worktree policy decides only when it declares none. --base overrides both,
and --locked-base falls back to the commit the lock pins. remove refuses
uncommitted or unpushed work without --force and keeps the notes. prune
forgets vanished worktrees; --merged lists, and with --apply removes, clean
worktrees whose commits all reached that branch, and says why it keeps the
others. list shows each worktree's agent name (<repo>/<task>).`,
    examples: ['gojo worktree create shop api 123-add-coupon', 'cd "$(gojo worktree path shop api 123-add-coupon)"'],
  },
  {
    name: 'repo', group: 'Daily work', aliases: ['repos'],
    load: () => import('./repo.mjs'),
    arity: { list: 0, add: 1, remove: 1, update: 1, branch: Infinity },
    summary: 'declare, list and update repositories',
    usage: [
      'repo list [--json]',
      'repo add <url|group/repo> [--ref BRANCH] [--path PATH] [--group G]',
      'repo remove <path|group/repo> [--force]',
      'repo update [group/repo] [--ff-only] [--quiet] [--json]',
      'repo branch [group/repo ...|--all] [--apply] [--untrack] [--json]',
    ],
    details: `add declares a repository in domain.json without cloning it; the path
comes from the URL and the branch is develop, else master, else main. The
clone follows that branch, tasks start from it and pull requests target it;
to change it, edit ref in domain.json. remove drops the declaration and
leaves the clone on disk (--force skips the dirty-clone check). update
fetches and fast-forwards each main clone's declared branch only; anything it
cannot move is reported and exits 1. After add, remove or update, run
gojo sync --update-lock.

branch gives a main clone a local gojo branch: the declared branch's files
plus team docs in gojo-docs/ (Markdown and Mermaid). Without --apply it only
shows what it would do. The branch stays on this machine: it is never pushed,
and domain.json and the lock keep the declared branch. gojo sync and repo
update merge the declared branch into it. --untrack returns the clone to the
declared branch and keeps the gojo branch and its docs. Edit the docs with
gojo start --docs --local. Deleting the clone deletes them.`,
    examples: ['gojo repo add git@host:shop/api.git', 'gojo repo update --json'],
  },
  {
    name: 'sync', group: 'Daily work',
    load: () => import('./sync.mjs'),
    arity: 0,
    summary: 'apply domain.json (--update-lock records new commits)',
    usage: ['sync [--update-lock|--frozen] [--commit] [--no-plugins] [--no-mcp] [--no-agents] [--install-plugin] [--trust] [--strict]'],
    details: `Reconciles the workspace with domain.json: clones, submodules, skills,
hooks, the managed CLAUDE.md section and MCP clients. --update-lock records
the current commits; --frozen fails instead of changing the lock. --no-mcp
skips the gateway and client registration (sync never fetches Git bundle
sources; gojo mcp bundle sync does); --no-plugins skips APM and profile
plugins and the gojo Claude Code plugin; --no-agents skips CLAUDE.md and hooks.
The official gojo Claude Code plugin is offered after the trust gate;
--install-plugin explicitly installs it without a terminal (-y alone never
does). Submodule registration and
removal are staged without a commit by default; --commit explicitly makes
the path-limited local commits and never pushes. --strict (or GOJO_STRICT=1)
exits 1 when an actionable warning was printed, after the sync is done.`,
    examples: ['gojo sync', 'gojo sync --update-lock', 'gojo sync --install-plugin'],
  },
  {
    name: 'trust', group: 'Daily work',
    load: () => import('./trust.mjs'),
    arity: 0,
    summary: 'review shared commands, hooks and MCPs before they run',
    usage: ['trust [--show|--revoke] [--mode source|strict] [--json] [--workspace DIR]'],
    details: `A shared workspace can make gojo run checks, tools, plugins, hooks and
MCP servers on your machine. gojo shows them and asks first; the answer is kept
per machine and asked again when something new arrives. --show lists what
would run, bare trust records it, --revoke forgets it. Without a terminal an
untrusted workspace fails closed. --trust on new, init, clone, sync and
setup records trust for that run; -y never implies it.

Two modes. strict asks again for every change. source (the default for a
workspace cloned from a team repository) accepts a change without asking
when the files that decide what runs are byte-identical to the team branch
on origin, and prints one 'workspace update:' line. Uncommitted edits, local
commits, domain.local.json additions, a different origin and an unreachable
remote all still ask, and fail closed without a terminal. Source mode is
only as safe as the review of that branch. --mode source records trust for
the current content and switches to source; --mode strict switches back.`,
    examples: ['gojo trust --show', 'gojo trust', 'gojo trust --mode strict'],
  },

  // ── MCP servers ──────────────────────────────────────────────────────────
  {
    name: 'mcp', group: 'MCP servers',
    load: () => import('./mcp.mjs'),
    arity: {
      up: 0, restart: 0, down: 0, status: 0, clients: 0, use: Infinity, enable: Infinity, disable: Infinity,
      import: 0, logs: 0, check: Infinity, manifest: 0, move: Infinity,
      bundle: { list: 0, sync: 0, inspect: 1, add: 1, remove: 1, build: 1 }, token: 0,
    },
    summary: 'run the local gateway and register clients',
    usage: [
      'mcp up|down|restart|status',
      'mcp clients [--status] [--json]',
      'mcp enable|disable <name...> [--client ID]...',
      'mcp use [name...]|--all|--declared|--none|--reset',
      'mcp check [name...]',
      'mcp manifest [--all] [--out FILE]',
      'mcp move [name...] [--from user|workspace] [--to profile] [--replace] [-y]',
      'mcp logs [-f]',
      'mcp bundle add <file.mcpb> [--name ROUTE] [--set key=value]... [--replace]',
      'mcp bundle build <source-dir> [--out DIR]',
      'mcp bundle list|inspect <file>|remove <route>|sync',
    ],
    internal: [
      'mcp import --from <file> [--overwrite]   import gateway credentials into ~/.gojo.json',
      'mcp token --header-json --token-file FILE   Claude Code headersHelper only; emits auth to its client',
    ],
    details: `up runs the gateway on this machine; it serves only the routes this
workspace selects, with only their credentials, at
http://127.0.0.1:<port>/profile/<profile>/mcp/<name>, where <profile> is
the workspace's gojo profile. A URL that names another profile is refused,
so a client left pointing at another workspace's profile gets an error
instead of this workspace's servers. /mcp/<name> and the older /<name>
address (deprecated) reach the same routes without naming a profile.
The same process serves the workspaces' artifacts and the
console (gojo console open); down stops all three. clients registers the
declared MCPs in Claude Code, Cursor, Claude Desktop and Codex without
starting the gateway; --status shows, without writing, which route each
client should list and which it does (--json for scripts). enable and
disable choose that per client (--client claude-code, cursor,
claude-desktop or codex; repeatable, default all) for routes the workspace
selects, kept in domain.local.json on this machine; disable removes only
entries gojo wrote. Cursor, Claude Desktop and Codex are shared by every
workspace, so the last one to sync them wins (gojo doctor flags routes
left at another profile's address). Claude Code's .mcp.json uses the
profile address too; GOJO_MCP_CLAUDE_CODE_URLS=mcp keeps /mcp/<name> and
=legacy keeps /<name>, for a managed allowlist that matches fewer path
segments. use chooses which MCPs
this machine enables:
--all selects every route from the bundled, environment and workspace
catalogs, --declared selects the shared domain set, and a bare terminal run
picks interactively. Colliding catalog names are exposed with deterministic
source prefixes rather than silently choosing a version. check runs an
initialize handshake.
manifest prints one combined JSON description of every route the gateway
serves (kind, required variable names, enabled, configured) and is also
written to <state>/mcp/manifest.json whenever clients are registered; it
works with the gateway stopped and never contains credential values. A
running gateway serves that file at http://127.0.0.1:<port>/manifest.json
(same client auth as its routes). bundle manages MCP Bundles (.mcpb)
pinned by sha256; bundle build packs a source directory (manifest.json plus
the server files) into <name>-<version>-<sha8>.mcpb and prints the pin.
move takes MCP servers you configured directly in a client (user scope by
default; --from workspace for this workspace's own client configs) into the
active environment's catalog: credential values go to ~/.gojo.json and the
catalog keeps only \${VAR} references; the routes are enabled for you on
this machine (domain.local.json), and the hand-made client entries are
removed after a backup (asked on a terminal, -y to accept, never without a
terminal) so the gateway's routes replace them. Bare, it lists them.`,
    examples: ['gojo mcp status', 'gojo mcp use github jira', 'gojo mcp disable github --client cursor', 'gojo mcp clients --status'],
  },
  {
    name: 'console', group: 'MCP servers',
    load: () => import('./console.mjs'),
    arity: { open: 0, url: 0, api: 1 },
    summary: 'open the gateway console in your browser',
    usage: ['console [open|url]'],
    internal: ['console api <op> --api N --name WS   JSON on stdin; run by the gateway for the console, not by you'],
    details: `The gateway serves a local console at http://127.0.0.1:<port>/: the
workspaces and environments on this machine, each workspace's MCP servers
with a switch per client (Claude Code, Cursor, Claude Desktop, Codex),
doctor results and a Refresh that runs gojo sync without touching the
gateway, plugins or agent files. Anything that needs credentials or an
install is shown as the command to run instead. open signs your browser in
with a one-time code (single use, 60 seconds; the gateway token is never
put in a URL or printed) and needs a running gateway: gojo mcp up, or gojo
artifacts up for artifacts and the console alone. url prints the address.
The console is off when client auth is off (GOJO_MCP_REQUIRE_TOKEN=0) or the
gateway does not listen on loopback.`,
    examples: ['gojo console open', 'gojo console url'],
  },
  {
    name: 'artifacts', group: 'MCP servers',
    load: () => import('./wiki.mjs'),
    arity: { show: 0, set: 1, unset: 0, url: 0, open: 0, up: 0, down: 0, status: 0, path: 0, publish: 0, take: Infinity, browse: 1 },
    summary: 'serve your HTML and Markdown outputs at /artifacts',
    usage: [
      'artifacts [show|set <url> [--ref BRANCH]|unset|url|open|up|down|status]',
      'artifacts path',
      'artifacts publish [-m MESSAGE]',
      'artifacts take <file>...',
      'artifacts browse <folder> [--remove]',
    ],
    details: `When the environment declares an artifacts repository for its
organization, artifacts/ leads to this workspace's folder in one shared clone.
publish commits that folder alone and pushes it (never by force) after looking
for secrets and large files. That shares it with everyone who can read the
repository, so an agent asks the user first. Teammates' commits arrive on their
own. When a teammate changed the same part of a file, publish stops and names
it; take replaces your file by the team's version and keeps a copy of yours.
browse also downloads another workspace's folder to read; path prints yours.
Without a repository, artifacts stay local to this machine and may be lost.
The MCP gateway serves the artifacts folder of every registered workspace,
read-only, at /artifacts/<workspace>/ on its own port; /artifacts/ lists
them. Which workspace is active makes no difference (run gojo artifacts up
once, so that gojo mcp up in a workspace without MCP servers keeps the
gateway). gojo artifacts url prints the address for the workspace you are
in. Every teammate who clones the artifacts repository sees the same files
on their own gateway; gojo sync keeps the clone current. gojo artifacts open
signs a browser in with a one-time code (single use, 60 seconds; the gateway
token never leaves gojo) and mounts the folders first when the running
gateway lacks them. up serves them now: they are mounted on a running
gateway without a restart, or a gateway starts for artifacts and the console
alone (no MCP routes, no credentials). down unmounts them (a gateway with
MCP routes keeps running; an artifacts-only one stops). Both are remembered
on this machine; status shows the folder, that choice and the live mount.
Dotfiles, symlinks and anything outside the folder are never served.`,
    examples: ['gojo artifacts up', 'gojo artifacts open', 'gojo artifacts set git@host:team/artifacts.git'],
  },
  {
    name: 'mcps', group: 'MCP servers', label: 'mcps', topLevel: false,
    load: () => import('./mcps.mjs'),
    arity: 1,
    summary: 'list MCPs available, needed and configured here',
    usage: ['mcps [available|needed|configured|missing] [--json]'],
    examples: ['gojo mcps', 'gojo mcps missing'],
  },
  {
    name: 'add-mcp', group: 'MCP servers', audience: 'maintainer', label: 'add-mcp <name>',
    load: () => import('./add-mcp.mjs'),
    arity: 1,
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
    load: () => import('./skills.mjs'),
    arity: { list: 0, show: 1, install: Infinity },
    summary: "list, read and install gojo's Claude Code skills",
    usage: ['skills [list]', 'skills show <name>', 'skills install [--scope user|workspace|directory] [name...]'],
    details: `list shows the skills that ship with gojo and where each is installed.
show prints one; task-start, gojo-task-start and gojo:task-start all work.
With the gojo plugin, Claude loads the skills this way inside a workspace.
install copies them, if you do not use the plugin: gojo-setup into the Claude
config home, the others into the current workspace (--scope workspace), the
gojo directory ~/gojo (--scope directory) or the config home (--scope user).`,
    examples: ['gojo skills list', 'gojo skills show task-start', 'gojo skills install'],
  },
  {
    name: 'autoupdate', group: 'Workspace and machine', topLevel: false,
    load: () => import('./autoupdate.mjs'),
    arity: { on: 0, off: 0, status: 0, run: 0 },
    summary: 'keep main clones current from the system scheduler',
    usage: ['autoupdate on [--minutes N]|off|status'],
    details: `Main clones of a workspace that follows origin (repositories.follow, the
default for a team workspace) are fast-forwarded by gojo start, gojo sync,
gojo repo update and, at most every 30 minutes, when a Claude session starts
(GOJO_AUTO_UPDATE_MINUTES, 0 turns that off). autoupdate on adds the system
scheduler: a launchd agent on macOS or a systemd user timer on Linux runs the
same update for every registered workspace every 30 minutes (--minutes 5..1440),
even with no session open. It only fast-forwards; a dirty, diverged,
wrong-branch or busy clone is skipped. SSH must work without a prompt: load
your key with ssh-add (macOS: ssh-add --apple-use-keychain). off removes the
job. GOJO_FOLLOW=0 disables following everywhere.`,
    examples: ['gojo autoupdate on', 'gojo autoupdate status'],
  },
  {
    name: 'hooks', group: 'Agents',
    load: () => import('./hooks.mjs'),
    arity: { status: 0, install: 0, uninstall: 0 },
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
    name: 'agents-md', group: 'Agents', audience: 'maintainer',
    load: () => import('./agents-md.mjs'),
    arity: 0,
    summary: 'refresh the gojo section of CLAUDE.md',
    usage: ['agents-md [--check]'],
    details: `Writes the managed gojo section of the workspace CLAUDE.md (and AGENTS.md
when present) from domain.json. sync does it too unless --no-agents.
--check only reports a stale section.`,
    examples: ['gojo agents-md', 'gojo agents-md --check'],
  },
  {
    name: 'shell-init', group: 'Agents', audience: 'maintainer', label: 'shell-init', topLevel: false,
    load: () => import('./shell-init.mjs'),
    arity: 1,
    summary: 'add the opt-in claude shell function',
    usage: ['shell-init [zsh|bash]'],
    details: `Prints a claude function that exports GOJO_AGENT and warns in read-only
main clones; with GOJO_HERDR=1 and herdr installed, a worktree opens in
herdr. Add eval "$(gojo shell-init zsh)" to your rc file.`,
    examples: ['eval "$(gojo shell-init zsh)"'],
  },
  {
    name: 'hook', hidden: true,
    load: () => import('./hook.mjs'),
    arity: 1,
    summary: 'the handler Claude Code hooks call',
    internal: ['hook session-start|pre-tool-use|stop|subagent-start   event JSON on stdin; called by Claude Code, not by you'],
  },

  // ── Workspace and machine ────────────────────────────────────────────────
  {
    name: 'workspaces', group: 'Workspace and machine', aliases: ['workspace'],
    load: () => import('./workspaces.mjs'),
    arity: { list: 0, use: 1, switch: 1, add: 2, register: 2, remove: 1, forget: 1 },
    summary: 'list and switch workspaces',
    usage: ['workspaces [list]', 'workspaces use <name|path>', 'workspaces add <name> <path>', 'workspaces remove <name|path>'],
    details: `use switches the default workspace. add registers an existing workspace
without switching. remove forgets an inactive workspace and never deletes
its files. Inside a workspace, commands use that workspace regardless of the
default.`,
    examples: ['gojo workspaces', 'gojo workspaces use team'],
  },
  {
    name: 'setup', group: 'Workspace and machine',
    load: () => import('./setup.mjs'),
    arity: 0,
    summary: 'run environment checks and required plugins',
    usage: ['setup [--profile NAME] [-y] [--install-tools] [--install-plugin] [--create-ssh-key] [--accept-host-keys] [--no-mcp] [--trust] [--strict]'],
    internal: ['setup --git-ssh URL   deprecated: use gojo clone <url>'],
    details: `Prepares this machine for the workspace: selects and verifies the
environment, installs the command-line tools its 'tools' list declares
(one confirmation, default no; -y never installs; without a terminal only
--install-tools installs), runs its declared checks, syncs mandatory plugins
and registers MCP clients. The official gojo Claude Code plugin is offered
interactively; --install-plugin explicitly installs it without a terminal
(-y alone never does). Tools are part of the trust review. Each Git
provider's hosts are pinned to one key in ~/.ssh/config, reusing a key you
already have when there is one; creating a key or editing your ssh config
needs a terminal and a yes (--create-ssh-key answers it; -y does not).
Optional compatibility tools are never prompted for. --strict (or
GOJO_STRICT=1) exits 1 after setup when a check failed or an actionable
warning was printed.`,
    examples: ['gojo setup', 'gojo setup -y --install-tools', 'gojo setup --install-plugin', 'gojo setup --no-mcp'],
  },
  {
    name: 'plugins', group: 'Workspace and machine', audience: 'maintainer', topLevel: false,
    load: () => import('./plugins.mjs'),
    arity: { status: 0, list: 0, sync: 0 },
    summary: 'install the required APM plugins into Claude',
    usage: ['plugins [status|sync]'],
    examples: ['gojo plugins status', 'gojo plugins sync'],
  },
  {
    name: 'profile', group: 'Workspace and machine', audience: 'maintainer',
    load: () => import('./profile.mjs'),
    arity: { list: 0, validate: 1, use: 1, create: 1 },
    summary: 'manage environments',
    usage: ['profile list', 'profile create <name> [--from NAME] [--in-domain] [--path DIR]', 'profile validate <name>', 'profile use <name> [--source GIT-URL [--path FOLDER] [--ref REF]]'],
    details: `Environments come from the workspace (.gojo/profiles/<name>, several per
workspace), the ones bundled with gojo, your home (~/.gojo/profiles) or Git.
use switches the workspace to another one. With --source it uses a profile
kept in a Git repository: --path names its folder when the repository holds
several, --ref the branch or tag. The lock pins the commit; gojo sync
--update-lock moves it to the newest one.`,
    examples: ['gojo profile list', 'gojo profile create team --from base --in-domain', 'gojo profile use acme --source <git-url> --path acme --ref main'],
  },
  {
    name: 'init-profile', group: 'Workspace and machine', audience: 'maintainer', topLevel: false,
    load: () => import('./init-profile.mjs'),
    arity: 1,
    summary: 'detect tools and your MCP servers into a new environment',
    usage: ['init-profile [name] [--from NAME] [--mcp NAMES|all|none] [--json] [-y]'],
    details: `Without a name it only reports: which of the known CLIs (git, gh,
az, jf, apm, claude, cursor, cursor-agent, plus any the source environment
declares) are installed here, with the install command for this platform,
and the MCP servers you configured yourself in your clients (user scope:
Claude Code, Cursor, Claude Desktop, Codex; never a workspace's, never their
values).
With a name it creates .gojo/profiles/<name> from the current environment
(--from picks another), writes those tools with their per-platform install
commands into its gojo.json, and asks which of your MCP servers move into
its mcp-catalog.json (--mcp chooses without asking; -y alone moves none).
Credential values go to ~/.gojo.json, the catalog keeps \${VAR} references.
Nothing is installed and the workspace's environment is not switched: gojo
profile use <name> does that, gojo setup offers the installs and gojo mcp
move <name> then enables a moved server and replaces its client entry.`,
    examples: ['gojo init-profile', 'gojo init-profile team --from base'],
  },
  {
    name: 'settings', group: 'Workspace and machine', audience: 'maintainer',
    load: () => import('./settings.mjs'),
    arity: { show: 0, set: 2 },
    summary: 'show or set machine defaults',
    usage: ['settings [show]', 'settings set defaultGojoHome|defaultProfile|username|workspace <value>'],
    details: `Machine defaults live in ~/.gojo/settings.json. defaultGojoHome is the
directory gojo clone and gojo new put workspaces in (gojo setup records
~/gojo). username names your <user>/<os> branch and is never shared.`,
    examples: ['gojo settings', 'gojo settings set defaultGojoHome ~/work/gojo'],
  },
  {
    name: 'metrics', group: 'Workspace and machine', audience: 'maintainer', topLevel: false,
    load: () => import('./metrics.mjs'),
    arity: 0,
    summary: 'summarize local pilot reliability and timing metrics',
    usage: ['metrics [--json] [--since YYYY-MM-DD]'],
    details: `Reads only this workspace's local task records and guard-block counter.
Reports aggregate apply reliability, PR and cleanup progress, cross-repo and
resume shares, and timing medians with explicit coverage. No provider calls,
telemetry, task titles, usernames, repository names, branches or URLs.`,
    examples: ['gojo metrics --json', 'gojo metrics --since 2026-12-01'],
  },
  {
    name: 'branch', group: 'Workspace and machine',
    load: () => import('./branch.mjs'),
    arity: 0,
    summary: 'switch between team and personal branches',
    usage: ['branch [--team NAME] [--user NAME]', 'branch --common'],
    details: `Creates or switches to <username>/<os>, or back to the shared team branch
with --common. Never commits or pushes.`,
    examples: ['gojo branch', 'gojo branch --common'],
  },
  {
    name: 'identity', group: 'Workspace and machine', topLevel: false,
    load: () => import('./identity.mjs'),
    arity: 0,
    summary: 'show your username and branch names',
    usage: ['identity [--user NAME]'],
    examples: ['gojo identity'],
  },
  {
    name: 'env', group: 'Workspace and machine', audience: 'maintainer', label: 'env, run',
    load: () => import('./env.mjs'),
    arity: 0,
    summary: 'list credential names; run a command with them',
    usage: ['env [--export]'],
    details: 'Lists stored credential names. --export prints export lines with the values.',
    examples: ['gojo env', 'eval "$(gojo env --export)"'],
  },
  {
    name: 'run', group: 'Workspace and machine', audience: 'maintainer', coveredBy: 'env',
    load: () => import('./run.mjs'),
    arity: Infinity,
    summary: 'run a command with stored credentials in its environment',
    usage: ['run <command...>'],
    examples: ['gojo run terraform plan'],
  },

  // ── Experimental ─────────────────────────────────────────────────────────
  {
    name: 'task', group: 'Experimental (may change)', audience: 'maintainer', aliases: ['tasks'], experimental: true,
    load: () => import('./task.mjs'),
    arity: {
      status: 1, note: Infinity, list: 0, show: 1, add: Infinity, init: 1, start: 1, block: 1, unblock: 1, done: 1, drop: 1, move: 2, share: 1, save: 0, land: 0,
      repo: { show: 0, set: 1, unset: 0 },
    },
    summary: 'legacy task tracker; removal planned for 0.40.0',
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
    details: `Deprecated: removal is planned for 0.40.0. Use gojo start and gojo finish
for cross-repo work. Existing task files are not deleted or auto-migrated.

States: in-discovery -> initialized -> working -> completed, plus blocked
and dropped. Tiers: user (~/gojo/tasks), mine (your user branch), workspace
(team branch), repo (the tasks repository, laid out by repo). start creates
one worktree per repository on one branch; done --cleanup removes the
task's clean, pushed worktrees.`,
    examples: ['gojo task add "Add coupon codes" --scope workspace', 'gojo task start t-ab12cd --repo shop/api --worktrees'],
  },
  {
    name: 'publish', group: 'Experimental (may change)', audience: 'maintainer', experimental: true,
    load: () => import('./publish.mjs'),
    arity: 0,
    summary: 'share the workspace as a Git superproject',
    usage: ['publish [--origin URL] [--branch NAME] [--apply] [--push] [--json]'],
    details: `Declared repositories become submodule gitlinks. A dry run by default;
--apply commits locally, --push also pushes. Never forces and never pushes
the child repositories. Run gojo sync --update-lock first.`,
    examples: ['gojo publish', 'gojo publish --origin git@host:team/workspace.git --push'],
  },
  {
    name: 'wiki', group: 'Experimental (may change)', audience: 'maintainer', experimental: true,
    load: () => import('./wiki.mjs'),
    arity: { show: 0, set: 1, unset: 0 },
    summary: 'the shared Markdown wiki: a folder or its own repository',
    usage: ['wiki [show|set <url> [--ref BRANCH]|unset]'],
    details: `The Markdown-only, human-first wiki: a folder in the workspace, or its
own repository (cloned and locked; set looks for a wiki branch).`,
    examples: ['gojo wiki show', 'gojo wiki set git@host:team/wiki.git'],
  },
  {
    name: 'foreach', group: 'Experimental (may change)', audience: 'maintainer', experimental: true,
    load: () => import('./foreach.mjs'),
    arity: 0,
    summary: 'run a command in each worktree of a task',
    usage: ['foreach [--task T] [--repo group/repo]... [--json] -- <command...>'],
    details: `Without --task it runs in every main clone, where only read-only git is
allowed. Exits 1 when any run fails.`,
    examples: ['gojo foreach --task fix-login -- git status --short'],
  },
  {
    name: 'herdr', group: 'Experimental (may change)', audience: 'maintainer', experimental: true,
    load: () => import('./herdr.mjs'),
    arity: { install: 0, sync: 0, open: 3 },
    summary: 'open repositories and tasks in herdr',
    usage: ['herdr [install]', 'herdr sync [--recreate] [--json]', 'herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]'],
    details: `One herdr space per cloned, declared repository, and a tab per task
worktree. open never clones or creates worktrees. install uses Homebrew on
macOS.`,
    examples: ['gojo herdr sync', 'gojo herdr open shop api 123-add-coupon'],
  },
  {
    name: 'orca', hidden: true, experimental: true,
    load: () => import('./orca.mjs'),
    arity: { install: 0, start: 0, stop: 0, status: 0 },
    summary: 'manage the optional Orca server',
    usage: ['orca install|start|stop|status'],
  },
];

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
