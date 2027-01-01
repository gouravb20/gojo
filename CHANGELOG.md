# Changelog

## [0.42.0] - unreleased

What a team has to do is in [Upgrading to 0.42](docs/upgrade-0.42.md).

### Breaking
- `gojo start <name> --repos … --docs` now starts a shared docs session: the docs
  go to the workspace repository and are sent as one pull request. What it did
  before, docs on a local `gojo` branch that stays on this machine, is
  `gojo start <name> --repos … --docs --local`. Local docs tasks that are already
  open resume and finish as before.
- New workspaces go to `<gojo home>/<organization>/<workspace>`, for example
  `~/gojo/acme/shop`. Before, it was `~/gojo/shop`. The organization is
  `organization` in the profile's `gojo.json`, else the profile's name, so a
  workspace on the bundled profile goes to `~/gojo/base/<workspace>`. Existing
  workspaces stay where they are and keep working. Scripts that `cd` into a new
  clone need the new path, or a directory of their own:
  `gojo clone <git-url> <dir>`.

### Security
- In 0.41.0 and earlier, `gojo status`, `gojo doctor` and the start of a Claude Code
  session with gojo's hooks could run a command that came with a workspace
  repository, before you trusted that workspace. gojo now lists the files of the
  shared folders without running anything they bring. Upgrade before you open a
  workspace repository that you don't trust.

### Added

Organizations and artifacts
- `gojo clone --name NAME` gives a clone another folder name than the team's, for
  a second clone or for two teams with the same name. `gojo workspaces` shows the
  organization of each workspace. See [layout](docs/reference/layout.md).
- One artifacts repository for a whole organization. When the profile declares
  `artifacts`, `gojo sync` clones it once per organization, checks out only the
  folders of this machine's workspaces and makes `artifacts/` a link to the
  workspace's folder. A folder that has files is never replaced. Not on Windows in
  this release: there, artifacts stay local. See
  [artifacts](docs/reference/artifacts.md).
- `gojo artifacts publish [-m MESSAGE]` pushes the workspace's folder, and only
  that, to the organization's repository. It refuses secrets, large files, links,
  Git LFS files, `.claude` folders, names that are one file on macOS and Windows, and
  conflicts. It never forces a push, and says what it deletes for the team and which
  files it leaves out. A file that somebody purged from the repository's history
  isn't published again.
- `gojo artifacts take <file>...` puts the team's version of a file in place after a
  conflict and keeps a copy of yours. `gojo artifacts path` prints the folder, and
  `gojo artifacts browse <folder>` checks out another workspace's folder to read.
- `artifacts.folder` and `artifacts.maxFileMiB` in `domain.json`. gojo 0.41.0
  rejects a `domain.json` that has them, so upgrade the whole team first.
- The gateway also serves an organization's artifacts at
  `/profile/<organization>/artifacts/`.

Docs and shared context
- `gojo docs <group/repo>[,…]` writes docs about product repositories: Claude
  opens in the read-only code with a docs folder of the workspace repository
  attached. `gojo docs finish` shows what would be sent, `--apply` opens one pull
  request, and `--cleanup` removes the worktrees after the merge. Teammates can push
  to the same session: `--apply` merges their commits and never forces a push. For
  a conflict in a picture or a deleted file it wants a decision, or `-y` for what is
  in the folder. Docs that were not sent are never removed without `--exclude` or
  `--force`. `--scratch` adds
  a throwaway copy of the code for tools that build it or write next to it. The
  team branch, named like the team, must be on the workspace repository's `origin`.
  See [docs sessions](docs/reference/docs.md).
- `gojo docs view` opens the docs in the gateway console: shared context, docs per
  repository, wiki, and the drafts of open docs sessions.
- New workspaces keep their reviewed docs in `context/`, with a first set of files.
  A workspace that uses `docs/` keeps it.
- `gojo context` lists the layers of context for the current directory,
  `gojo context check` validates the shared folder, and `gojo context update`
  writes `repos.md`, the list of repositories, from `domain.json`. A profile can
  have a `context/` folder for the whole organization. See
  [shared context](docs/reference/context.md).
- `context.reviewers` in `domain.json`: who is asked to review a docs pull
  request. gojo 0.41.0 rejects it, so upgrade the whole team first.
- A session start tells the agent which shared docs apply where it is. It also
  lists the team's skills from `.gojo/skills/`, now also in main clones, task
  worktrees and subagents.

Guard
- A doc that an agent writes into product code is refused with the path to use
  instead: the docs folder of the open session, or the `gojo docs` command that
  starts one.
- The shared context folder accepts only Markdown, Mermaid, SVG and PNG, within
  size limits. In a workspace whose `context.source` is `docs`, the default for
  existing ones, this holds only below `docs/repos/` and in docs sessions. With
  any other source it holds for the whole folder: files of other types that Git
  already tracks stay editable and may move within the folder, new ones are
  refused. Copying in a folder with more than 2,000 files is refused too.
- `git push` from the scratch copy of a docs session is refused.
  `gojo docs finish` sends the docs.
- The organization's artifacts accept only writes to the workspace's own folder.
- `gojo artifacts publish`, run by an agent, asks the user first.
- `gojo skills show <name>` for a team skill needs no approval. See
  [Shared folders in the guard](docs/reference/agents.md#shared-folders-in-the-guard)
  for what the guard doesn't see.

Profiles and the gateway
- One Git repository can hold several profiles, one folder each. `path` in
  `domain.json` `profile` now names the folder for a Git source; before, it was
  ignored and the profile had to be at the repository's top level. The lock
  records the folder. Older gojo versions can't load such a profile, so upgrade
  the team first.
- `gojo profile use <name> --source GIT-URL [--path FOLDER] [--ref REF]` points a
  workspace at a profile kept in a Git repository. It checks the profile before
  it changes `domain.json`.
- The gateway serves the artifacts of every registered workspace, each at
  `/artifacts/<workspace>/`, whichever workspace is active. `/artifacts/` lists
  them, and the console's overview links to each. Registering, switching and
  forgetting a workspace needs no restart. After upgrading, `gojo mcp restart`
  turns this on for a gateway that is already running.

### Changed
- Task records and notes are in `.gojo/state/`. Before, they were in
  `.gojo/context/`. gojo still reads them there and writes only to the new place;
  an older gojo doesn't see tasks that this one started. The worktree policy's
  `context_root` is `.gojo/state/active` when it is not set.
- A task record that is committed to the workspace repository is ignored. Records
  belong to one machine, and a pulled one may name any folder.
- `gojo workspaces`, `--workspace` and `GOJO_WORKSPACE` find a workspace in any
  letter case where the disk ignores case, and gojo records the spelling on disk.
- `gojo trust --show` names the organization's artifacts repository. It is content
  that gojo never runs, so it is not part of what you trust.
- A change in the shared docs folder no longer makes `domain.lock.json` out of
  date, so a merged docs pull request needs no `gojo sync --update-lock`.
- The background refresh at session start also fetches the organization's
  artifacts.
- `/artifacts/` is now the list of workspaces, not one workspace's folder. An
  address without a workspace name redirects to the default workspace when it
  has that path. `gojo artifacts url` and `open` use the page of the workspace
  you are in.
- `artifacts.path` set to the workspace itself (`"."`) is no longer served.
- A Git source without `gojo.json` at its top level now names the folders that
  have one.
- `gojo mcp move` into a Git profile says to change the profile in its own
  repository. Before, it suggested a copy command that doesn't work for a Git
  profile.

### Fixed
- `gojo mcp up` in a workspace without an artifacts folder no longer unmounts
  another workspace's artifacts from a running gateway. In a workspace that
  selects no MCP server it still stops the gateway, unless `gojo artifacts up`
  was run once on this machine.

### Known limits in 0.42.0
- **Everybody upgrades first.** gojo 0.41.0 can't use a workspace whose
  `domain.json` has the new keys, or whose `artifacts/` 0.42.0 has linked.
- **Windows** is untested in this release, and `artifacts/` isn't linked there.
- **The guard is a heuristic.** It reads the command line. It doesn't see what a
  script does, a Git command started through `env` or `sudo` or with the repository
  in `GIT_DIR`, or a file written by tools such as `rsync` and `dd`.
- **Docs sessions:** gojo doesn't merge the team branch into a session. When both
  changed a file, a person resolves it with Git.
- **Artifacts, updates:**
  - The repair after an interrupted update is tested with stopped processes and
    failed writes, not with a real power loss. A lock file that Git left behind is
    yours to delete; gojo names it.
  - Between a pull that changes `artifacts.folder` and the next `gojo sync`, the
    gateway doesn't serve that workspace's artifacts.
  - `gojo sync` replaces a link of your own in the place of `artifacts/` when it
    leads to another folder of the organization's clone. It touches no file.
  - Of two names that are one file on macOS, both are left out there until somebody
    renames one in the repository or on Linux. Until then `gojo artifacts take` refuses
    the whole folder; name the other files one by one.
  - To purge a file, rewrite the same branch. When the clean history goes to a new
    branch and the old one is removed, clones with the old history stop updating.
    Renaming the branch from `x` to `x/y` stops them too.
- **Artifacts, publishing:**
  - After a teammate removed a folder whose name differs from yours only in upper and
    lower case, the first publish can say that there is nothing to publish. Publish
    again.
  - The secret scan doesn't read binary or UTF-16 files.
  - `CLAUDE.md` is published and received like any other file. A `.claude` folder
    that somebody pushed with Git is received too.
  - On macOS, a rename that changes only upper and lower case is published for files,
    not for folders.
  - gojo never deletes the copies that `gojo artifacts take` keeps. After a `take`,
    the file can count as unpublished until the next publish.
  - The secret scan is slow on very long lines without a break: 200 KB of hex in
    one line takes about 14 seconds.
- **Task names:** a task record that somebody committed is ignored. Don't use its
  name for a task of your own: gojo would not find that task again.
- **GitHub and Azure DevOps:** `finish --apply` and `docs finish --apply` are tested
  against stand-ins for `gh` and `az`, not yet against a live provider.

## [0.41.0] - 2026-12-25

### Added
- `gojo skills show <name>` prints one of the skills that ship with gojo.
- The Claude Code guard asks before a destructive shell command runs in a
  gojo workspace: `rm -rf` (except folders a build recreates, such as
  `node_modules` or `dist`), force pushes and remote branch deletes, git
  commands that skip the git hooks, SQL that drops, deletes or truncates
  data, and BigQuery, Cloud Storage and S3 deletes. Set
  `guards.destructive` in `domain.json` to `ask` (default), `deny` or `off`.
  Denials count under the new `destructive` category in `gojo metrics`.
  An older gojo rejects a `domain.json` that has `guards`, so upgrade the
  team first.
- Heal loop: agents can propose fixes to the workspace's own guidance (skills,
  agents, commands, docs) and a person decides on each one. The new `gojo-heal`
  skill (`/gojo:heal`) records, reviews and applies proposals. The `Stop` hook
  asks once per session, only when the session changed something, whether a
  lesson is worth recording, in the same prompt as the task notes reminder.
  `gojo status` and `SessionStart` show how many proposals wait, and
  `gojo status --json` has a new `heal` field. It is off until the workspace has
  a `.gojo/heal/` folder (an existing `.claude/heal/` also works).
  `gojo publish` includes `.gojo/heal/`.

### Changed
- Task worktrees start from the branch `domain.json` declares for the
  repository (`ref`), and `gojo finish` opens the pull request against it.
  Before, the worktree policy chose, so a repository could follow one branch
  while its tasks started from another. The policy's branch settings now decide
  only for a repository that declares no branch. If origin does not have the
  declared branch, `gojo start` and `gojo worktree create` stop instead of
  using another one. To start from a different branch, change the repository's
  `ref`; `gojo doctor` warns about a `base_branch_overrides` entry that no
  longer decides.
- `gojo start` and `gojo worktree create` print the branch each worktree starts
  from, and say so when the policy alone would have picked another.
- Claude sees the skills of the gojo plugin only inside a gojo workspace;
  everywhere else they are hidden from it (`disable-model-invocation`). Inside a
  workspace the `SessionStart` hook, and the new `SubagentStart` hook for
  subagents, list them, and Claude loads one with `gojo skills show <name>`. The
  guard hook approves that command when nothing is added to it. You can still
  type `/gojo:<name>` in any session, and `/gojo:setup` must now be typed: asking
  in plain words to set up gojo no longer finds it. Upgrade the gojo CLI before
  the plugin, because with an older CLI Claude does not see the plugin's skills
  at all. Skills installed with `gojo skills install` are unchanged.

### Fixed
- `--base origin/<branch>`, used to resume a branch that is already on origin,
  recorded that branch as its own pull request target. The target is now the
  declared branch; the worktree still starts at the resumed one.
- `gojo worktree prune --merged` listed unmerged work as merged, and `--apply`
  removed its worktree, when the worktree had been cut from a feature branch:
  pushing to that branch counted as the merge. It now compares with the
  declared branch, and gives the reason for each worktree it keeps.

## [0.40.0] - 2026-12-24

### Added
- `gojo repo branch` gives main clones a local `gojo` branch: the declared
  branch's files plus team docs in `gojo-docs/` (Markdown and Mermaid only).
  It is a dry run without `--apply`. The branch is never pushed, and
  `domain.json` and the lock keep the declared branch. `gojo sync` and
  `gojo repo update` merge the declared branch into it, and `--untrack`
  returns a clone to the declared branch.
- `gojo start --docs` opens worktrees on those docs, and `gojo finish --apply`
  puts the change on the local `gojo` branch as one commit, without a push or a
  pull request.

### Changed
- `gojo finish` refuses a code task that contains commits from a local `gojo`
  branch.

## [0.39.1] - 2026-12-23

### Security
- `gojo mcp status` and `gojo mcp up` no longer print unchecked text from
  whatever answers on the gateway port. The `serving:` line shows the
  gateway's profile only when it is a valid profile name ("another profile"
  otherwise, "no profile URLs" when there is none), and the `gojo mcp up`
  error "gateway is up but serves a different catalog" shows the gateway's
  fingerprint only when it is 12 lowercase hex characters ("unknown"
  otherwise). Before, a non-gojo process
  holding the port could put arbitrary text, including terminal escape
  sequences, into this local output.

## [0.39.0] - 2026-12-23

### Added
- MCP routes have a profile address,
  `http://127.0.0.1:<port>/profile/<profile>/mcp/<name>`, where `<profile>`
  is the profile of the workspace that ran `gojo mcp up`: the gateway serves
  one profile at a time. Client registration writes it for Claude Code,
  Cursor, Claude Desktop and Codex. Once a request passes the usual `Host`,
  `Origin` and token checks (`403` and `401` come first), a request for
  another profile, or for any profile while the gateway serves none, gets
  `409` with a JSON-RPC error (`-32001`) that names only the profile the
  gateway serves and says to run `gojo mcp up` in the workspace you want; any
  other path under `/profile` is a plain `404`. Before, an entry left by another workspace silently
  reached whatever route of the same name the running profile served. A
  profile name longer than 64 characters gets no profile address; its routes
  stay at `/mcp/<name>`, with a warning.
- Health JSON gains `profile` and `mcp_endpoint`; the catalog (`GET /mcp`)
  gains `gateway.profile` and `servers[].mcp_url`; the console overview gains
  `gateway.profile` and `profiles[].serving`, and its Overview and
  Environments pages mark the served environment "gateway serves it". A Git
  environment gets the mark only while the workspace's lock pins it and that
  commit is cached on this machine.
- `GOJO_MCP_CLAUDE_CODE_URLS` takes `profile` (the new default), `mcp`
  (`/mcp/<name>`, the 0.37 and 0.38 address, for a managed allowlist of
  `/mcp/*`) or `legacy` (`/<name>`). Any other value is an error:
  "GOJO_MCP_CLAUDE_CODE_URLS must be profile, mcp or legacy (got '...')".
  Cursor, Claude Desktop and Codex always get the profile address.

### Changed
- The next registration pass (`gojo sync`, `gojo setup`, `gojo mcp up`,
  `gojo mcp clients`, `gojo add-mcp`, the console's client switches) moves
  every entry gojo wrote, at `/<name>`, `/mcp/<name>` or another profile's
  address, to the current profile's address in place. Codex tables gojo
  wrote are now upgraded too instead of being reported as conflicts: only
  the value on the table's `url` line changes, after a copy to
  `config.toml.bak`; an inline or dotted table stays a conflict. While a
  gateway older than 0.39.0 still runs, registration keeps writing
  `/mcp/<name>` so the clients keep working.
- `gojo mcp up` in a workspace with another profile restarts the gateway even
  when both catalogs are identical: the served profile's name and directory
  are part of the gateway's fingerprint, so two profiles of the same name
  from different sources restart it too, and so does moving a workspace that
  holds its own profile (`.gojo/profile` by default). Bundled and home
  profiles are unaffected by a workspace move.
- `/mcp/<name>` answers exactly as in 0.38 and is not deprecated. The
  deprecated `/<name>` alias's `Link` header now names the profile address,
  and `profile` joins `mcp`, `artifacts` and `manifest.json` as a route name
  without an alias.
- `gojo mcp status` shows the profile address and the served profile, and
  `gojo doctor` warns about client entries that use another address form or
  point at another profile; `gojo mcp clients` moves them. `gojo doctor` also
  warns when the running gateway serves another profile than the
  workspace's (`gojo mcp up` restarts it).
- Downgrade note: gojo 0.38 and older neither serve `/profile/...` nor
  recognize those entries as their own. After a downgrade they report every
  entry 0.39 wrote as a conflict and leave it, so the clients fail until you
  delete those entries (in `.mcp.json`, `~/.cursor/mcp.json`, the Claude
  Desktop file and Codex's `config.toml`) and run `gojo mcp clients` again.

### Fixed
- `gojo sync --help` no longer implies that a plain sync fetches Git bundle
  sources; only `gojo mcp bundle sync` does.

### Security
- Gateway refusals never repeat the requested profile segment and name a
  route only when it is a known one, and every route request is logged by
  its shape, whichever address form it uses: a known route name or the
  served profile's name as is, any other segment as `<?>`, and no query
  string. The profile check comes after the `Host`, `Origin` and token
  checks, so with client auth on an unauthenticated caller never learns
  the served profile's name.
- The profile segment is a consistency guard, not an access or identity
  boundary: `/mcp/<name>` and `/<name>` still reach every served route with
  the same Bearer token. Profiles of the same name from different sources
  share an address; `gojo mcp up` restarts the gateway between them, and
  SECURITY.md lists the residual.

## [0.38.1] - 2026-12-23

### Fixed
- The gateway console showed no MCP servers, and so no Variables section, for
  a workspace whose `domain.json` sets `mcp.enabled` to false while it selects
  routes. `mcp.enabled` only decides whether `gojo sync` starts the gateway;
  the console now lists the selected routes, their variables and the
  registered state per client whenever the workspace selects any. Writes were
  not affected: they already checked the selected routes.

## [0.38.0] - 2026-12-23

### Added
- The gateway console sets, replaces and clears the variables MCP servers
  use, on its MCP servers page for the workspace the gateway serves. The
  names are each server's `requiredEnv` and every `${VAR}` its definition
  references; no other name can be added. A name is editable only when a
  route the workspace selects uses it, it is not on a deny-list, and every
  reference to it, in every route of the catalog, is in a value slot (a
  header value other than a routing header, `requiredEnv`, an `env` value, a
  URL path or query after the host, a tool default, or a checked bundle
  `user_config` value) whose governing name does not name a location or a
  program (`JIRA_URL`, `MCP_SHELL_COMMAND`, `OPENAI_API_BASE`). Other rows
  are marked "terminal only", give their reason (`not_selected`,
  `unsafe_slot`, `bundle_unknown`) and show the terminal command
  (`gojo add-mcp <route>`, or `gojo mcp bundle sync` when a bundle file is
  not on this machine); a denied name gets no row. Each name shows required or
  optional, one state (set, from environment, not set) and "restart needed",
  or "not served" for a server the gateway does not serve. Values are
  write-only: the browser never receives one. They go to the credential
  store (`~/.gojo.json`, or `GOJO_SECRETS_FILE`), which every workspace on
  the machine shares, and take effect after `gojo mcp restart`; the console
  never restarts the gateway. A name set in the console, or cleared while
  the gateway still holds it, shows "restart needed" until then, even for
  the value the gateway already runs with. Read-only tabs show the states and the terminal command. See
  `docs/reference/console.md`.
- Console API: `POST /_console/api/v1/workspaces/<name>/env` with
  `{"set": {...}, "clear": [...]}` (at most 16 names and 64 KiB a request);
  each server in `GET /workspaces/<name>` gains `env` rows and the workspace
  `mcp.restart_needed`; the session reports `features.env_write`. New error
  codes: `unknown_variable`, `denied_variable`, `invalid_value` (400),
  `untrusted_workspace` (403) and `trust_surface_change` (409).

### Changed
- Credentials are no longer entered only in a terminal. 0.37.0 said
  "Installs, credentials, the route selection, environments and gateway
  restarts stay in the terminal"; the console now writes credentials too.
  Installs, `gojo add-mcp`, the route selection, environments, trust and
  gateway restarts still stay in the terminal.
- The console no longer shows the deprecated `/<name>` alias (the MCP servers
  page and the overview). The gateway still serves it, and the health and
  catalog JSON keep their `legacy_*` fields.

### Security
- A console session can be opened with the gateway token, which every MCP
  client config holds, so console credential writes are narrower than the
  terminal. They need the console's write checks (a session, the per-tab
  write token, `X-Requested-With`, JSON, the gateway's own `Origin`,
  same-origin `Sec-Fetch-Site`) and a workspace whose files match what this
  machine trusts. Only names a selected route uses, in value slots, are
  accepted: never the command or any of its arguments (Windows `.cmd` shims
  parse the command line again), `cwd`, a key, a routing header, a URL's
  scheme or host, or a slot under a `requiredEnv` name, `env` key,
  `user_config` key or tool argument key that names a location or a program,
  compared word by word (`URL`, `HOST`, `PATH`, `COMMAND`, `SUBDOMAIN`, ...;
  `BASE`, `ORIGIN`, `HOME`, `ROOT`, `SITE`, `INSTANCE`, `ACCOUNT` as the last
  word),
  and `GOOGLE_APPLICATION_CREDENTIALS`. A bundle's manifest is read from the
  unpacked bundle, or from its `.mcpb` file after the SHA-256 matches the pin.
- A deny-list refuses, in any letter case, names that change how programs
  start or where they read settings, because `gojo run` exports every stored
  value: the shell and its hooks, the C library's loader, allocator, locale
  and resolver settings (`LD_`, `DYLD_`, `GLIBC_`, `MALLOC_`, ...), the
  options of Node, Python, Perl, Ruby, Java, .NET, Go, Rust, Deno, Bun,
  Electron and their package managers and build tools, proxy, CA and TLS
  settings, files and services that hold other credentials or settings
  (`KUBECONFIG`, the AWS and Azure files, `CLOUDSDK_`, Docker, GnuPG), the
  tools gojo drives and gojo itself (`GIT_`, `SSH_`, `GOJO_`,
  ...), `XDG_` and `LC_` names, and names ending in `_PROXY`, `_OPTS`,
  `_OPTIONS`, `_ASKPASS`, `_PAGER`, `_EDITOR`, `_BROWSER` or `_PRELOAD`.
- Values are 1 to 8192 characters, not whitespace only, with no control
  character (tab included), DEL, C1 control, U+2028, U+2029, lone surrogate
  or `${`; the gateway and gojo both answer `invalid_value`. No answer, log
  line, job record or error carries a value. After a successful change the
  gateway also removes the stored values (4 or more characters) from every
  later console answer until it stops (memory only, the newest 256); values
  of a refused change stay scoped to their request.
- A write that would change the trust check of any workspace registered on
  the machine is refused with `409 trust_surface_change` and writes nothing:
  the trust check hides stored values of 4 or more characters and the store
  is shared, so a value that also appears in a workspace's trusted files
  would lock that workspace out. The message names the variables and
  workspaces. Store such a value in a terminal and review trust there.
- Console replies (error messages, job documents) and the gateway's console
  log lines no longer repeat strings the client chose. In 0.37.0 a console
  session could confirm a guess of a stored value this way: the console
  replaces stored values with `<redacted>` in everything it returns, so a
  guess echoed back, for example the workspace name in
  `GET /_console/api/v1/workspaces/<guess>`, came back as `<redacted>` when
  it matched. Replies now name only the workspaces, servers, variables and
  clients gojo knows, and use fixed text otherwise. A Refresh of a workspace
  that is not registered now answers `404 not_found` without starting a job.
- "Restart needed" for changes made outside the console compares
  HMAC-SHA256 digests under a fresh per-request nonce, and the digests never
  leave the gateway. A value saved in the console always shows "restart
  needed" until the restart, so saving a guess cannot reveal the running
  value. SECURITY.md has
  the threat table.

## [0.37.0] - 2026-12-23

### Added
- The MCP gateway serves a local web console at `http://127.0.0.1:<port>/`
  (a React page bundled with gojo in `mcp/console/`). `gojo console open`
  signs your browser in with a single-use code that expires after 60 seconds
  and opens it; only the tab it opens can make changes, and any other tab is
  read-only. `gojo console url` prints the address. Pages: an overview
  (gateway, artifacts, registered workspaces, environments), one page per
  workspace (setup, lock, repositories, tasks, MCP servers per client, doctor
  results), the MCP servers and the environments. Its actions run gojo
  itself: a switch per server and client, client registration, an offline
  doctor and Refresh
  (`gojo sync --no-plugins --no-mcp --no-agents`, then client registration and
  an offline doctor), one change at a time. Installs, credentials, the route selection, environments
  and gateway restarts stay in the terminal; the page shows the command. The
  console is off while client auth is off or the gateway is not on loopback,
  and `GOJO_MCP_CONSOLE=0` turns it off. See `docs/reference/console.md`.
- `GET /mcp` on the gateway returns a catalog of the routes it serves or cannot
  serve here (kind, state, tool count, needed variable names, address, enabled
  clients), with the Bearer token or a console session. It never contains a
  command, an upstream URL or a credential value.
- `gojo mcp enable|disable <name...> [--client ID]...` turns a selected route
  on or off per client (`claude-code`, `cursor`, `claude-desktop`, `codex`;
  default all four). The choice is kept in `domain.local.json`
  (`mcp.clients.<id>.disabled`, this machine only) and survives `gojo sync`
  and `gojo mcp use`. The named clients are registered again right away;
  disabling removes only entries gojo wrote and reports a hand-made entry as
  kept. Cursor, Claude Desktop and Codex are shared by every workspace on the
  machine, so the last workspace to register them wins.
- `gojo mcp clients --status` shows, without writing, which route each client
  should list and which it does; `--json` (which implies `--status`) prints it
  for scripts.
- `gojo artifacts up|down|status`. `up` serves the artifacts folder now: it is mounted on a
  running gateway without a restart (the gateway gains
  `POST /__control/artifacts`, Bearer token only), or a gateway starts for
  artifacts and the console alone, with no MCP route, credential or trust
  prompt. `down` unmounts it; a gateway with MCP routes keeps running and an
  artifacts-only one stops. Both are remembered for this machine in
  `<state>/mcp/features.json`. `status` shows the folder, that choice, the live
  mount, the gateway, the URL and the auth mode.
- `gojo artifacts open` mounts the folder on the running gateway when it is
  missing (unless this machine chose `gojo artifacts down`), and `gojo mcp up`
  fixes the mount of an already-running gateway in place. A new artifacts
  folder no longer needs `gojo mcp restart`.

### Changed
- Every client, Claude Code included, now reaches a route at
  `http://127.0.0.1:<port>/mcp/<name>`. Existing `.mcp.json` entries gojo
  wrote at `/<name>` are moved in place on the next registration pass
  (`gojo sync`, `gojo setup`, `gojo mcp up`, `gojo mcp clients`); a tracked
  `.mcp.json` and entries you wrote are left alone, and `gojo doctor` warns
  about entries still at `/<name>`. Migration: nothing to do. If your
  organization's managed Claude Code allowlist only matches one path segment
  and Claude Code stops loading gojo's servers (not verified),
  set `GOJO_MCP_CLAUDE_CODE_URLS=legacy` in your shell profile, run
  `gojo mcp restart` (so the console uses it too), then `gojo mcp clients`;
  `gojo doctor` fails on any value but `mcp` or `legacy`.
- A route named `mcp`, `artifacts` or `manifest.json` is served at
  `/mcp/<name>` only, with no single-segment alias. A route named `artifacts`
  and the artifacts folder can now be served together; before, the gateway
  refused to start.
- The gateway's health JSON reports `endpoint` and `claude_code_endpoint` as
  `/mcp/<mcp-name>` and adds `legacy_endpoint`, `legacy_aliases`, `console`,
  `features` and `api`. `gojo mcp check` and `engine.py --check` use
  `/mcp/<name>`.
- `gojo artifacts` is a regular command in the MCP servers group of
  `gojo --help` ("serve your HTML and Markdown outputs at /artifacts"). It
  was Experimental and listed only by `gojo help --maintainer` and
  `gojo help --all`. `gojo wiki` stays Experimental.
- `gojo mcp down` says that it also stops the artifacts mount and the console.
  `gojo mcp status` has a `console:` line, and its artifacts line says when
  this machine turned artifacts off and no longer asks for a restart.
- A stop that gojo decides on its own (`gojo mcp up` in a workspace that
  selects no route, `gojo artifacts down` of an artifacts-only gateway) only
  asks the gateway to stop with this installation's token. It no longer falls
  back to a signal, so a listener started by another gojo installation or
  state directory on the same port is left running, with a warning that names
  `gojo mcp down`. `gojo mcp down` itself is unchanged.
- While the console is on, a browser that opens `/` or `/mcp` without a
  session gets a short page that says to run `gojo console open` (still
  `401`); API callers still get the JSON with the Bearer token.
- `gojo artifacts open` signs the browser in with a one-time code into a
  read-only browser session, the same kind the console uses, instead of
  putting the gateway token in the address and a cookie. It needs a gateway
  started by this release: with an older one running it stops with "the
  running gateway predates safe sign-in; gojo mcp restart updates it". An old
  `/artifacts/...?token=` link still signs in once; the old `gojo_artifacts`
  cookie is no longer accepted, so run `gojo artifacts open` again. With
  client auth off it opens `/artifacts/` directly, as before.

### Deprecated
- The single-segment gateway address `http://127.0.0.1:<port>/<name>`. It
  still serves the route, with `Deprecation: true` and a `Link` to
  `/mcp/<name>`, and the gateway logs one line per route the first time it is
  used. No removal target is set. Replacement: `/mcp/<name>`. See
  `docs/deprecations.md`.

### Security
- The console's browser surface: the one-time code is minted only for the
  Bearer token and never printed, and the sign-in address refuses cross-site
  and same-site requests before it looks at the code. A valid code always
  signs in; only failures are limited. The session cookie (`HttpOnly`,
  `SameSite=Strict`, 8 hours, 30 minutes idle, memory only) holds a random id,
  never the token, and does not open MCP routes, the manifest or control
  endpoints. A console sign-in hands its tab a write token once, in the
  address fragment of the sign-in page, and the gateway never serves it
  again; artifacts sign-ins get none. Writes also need `X-Requested-With`,
  JSON and the gateway's own `Origin`; the console paths, `/` and `/mcp` are
  the only ones that accept an `Origin`, and only that one. Strict CSP, no
  framing, hash-checked files, allowlisted and scrubbed answers, rate and size
  limits, and gojo child processes with a fixed argument list, a non-secret
  environment and one change at a time. Every gateway start writes how to run
  gojo to `<state>/gateway/console-bridge.json` (mode 0600) and passes the
  engine that path, never the environment on its command line. Refresh runs
  `gojo sync`, which can fetch and clone with your Git credentials; it never
  installs, prompts or grants trust. Residual risks, named in SECURITY.md:
  browsers send the console cookie to every `127.0.0.1` port, and a stolen
  cookie can read console data and artifacts but not write; the one-time code
  is briefly on the browser opener's command line.
- Fixed in released behaviour: every file, listing and error under
  `/artifacts` now carries `Content-Security-Policy: sandbox` and `nosniff`,
  whatever its type. 0.36.0
  sandboxed only HTML, SVG and XHTML, so an XML artifact (an XSL stylesheet or
  an RSS feed rendered as a document) could run script with the gateway's
  origin. There is still no `Cross-Origin-Resource-Policy` on artifacts.
- Fixed in released behaviour: when the gateway answered a request without
  reading its body (a refusal for its `Origin` header, for example), 0.36.0
  left the body on the connection and read it as a second request that had
  not passed the `Origin` and `Host` checks. With client auth off, a web page
  could use this to call the MCP routes. A response sent before the body is
  read now closes the connection, on every path.
- Fixed in released behaviour: `gojo artifacts open` no longer puts the
  gateway token on a command line. 0.36.0 opened `/artifacts/?token=<token>`,
  so the token was briefly on the browser opener's command line, which other
  local users can read.
- Fixed in released behaviour: the raw-token artifacts cookie is gone. 0.36.0
  kept the gateway token itself in the `gojo_artifacts` cookie, which browsers
  also send to other `127.0.0.1` servers for their `/artifacts` path. The
  gateway no longer sets or accepts it, and the next sign-in deletes it.

## [0.36.0] - 2026-12-22

### Added
- `gojo mcp bundle build <source-dir> [--out DIR]` packs a bundle source
  directory (`manifest.json` plus the server files) into
  `<name>-<version>-<sha8>.mcpb` with a deterministic archive (sorted entries,
  fixed timestamps, normalized permissions, no symlinks), has the engine read it
  back, and prints the `mcpb`/`sha256` pin for `mcp-catalog.json`. The docs
  describe the team workflow: a bundle repository declared as a workspace
  repository and delivered through `mcp.bundleSources` with a commit pin.
- The MCP gateway serves the workspace's `artifacts/` folder read-only at
  `/artifacts/` on its own port and token (`--artifacts DIR`, passed by
  `gojo mcp up` when the folder exists). Each teammate's gateway serves their
  clone of the shared artifacts repository, kept current by `gojo sync`.
  Directory listings and `index.html`, Bearer or a cookie scoped to `/artifacts`
  (`gojo artifacts open` signs a browser in without printing the token),
  sandboxed HTML, and no dotfiles, symlinks or traversal. `gojo artifacts url|open`
  and `gojo mcp status` show it. See `docs/reference/mcp.md`.

## [0.35.0] - 2026-12-22

### Added
- Trust modes. `gojo trust --mode source` makes a workspace accept a change
  without asking when the files that decide what runs are byte-identical to the
  team branch on `origin` (freshly fetched), printing one
  `workspace update: ...` line. Uncommitted edits, local commits, ignored or
  untracked files in those paths, `domain.local.json` additions, a different
  origin, a machine-local profile and an unreachable remote still ask, and fail
  closed without a terminal. `gojo trust --mode strict` restores the old
  behaviour; `gojo trust --show` names the mode. `gojo finish --apply` applies
  source trust before checking test commands. The agent guard also denies
  `--mode source` and `GOJO_TRUST=`.
- `gojo clone` is the consent. It shows a short summary of what the workspace
  will do and asks `Continue? [Y/n]` (Enter accepts); `--review` shows the full
  list with `[y/N]`; `--trust` or `GOJO_TRUST=1` answers for scripts and CI.
  `-y` still never answers, and a clone without a terminal still fails closed.
  An accepted clone is put in source mode (above).
- `gojo clone` continues into `gojo setup` in the same process, so one command
  takes a fresh machine to a working workspace. On a terminal it asks one
  combined question (`install N missing tools (a, b) and the gojo Claude Code
  plugin? [Y/n]`, only the parts that apply) plus the SSH key question when no
  usable key exists; the user-scope hooks offer becomes a hint. `--install-tools`
  and `--install-plugin` (now also valid with `clone`) answer it for scripts, `-y`
  and a missing terminal never install, and `--no-setup` stops after the clone as
  before. The run ends with `ready: cd <workspace> && gojo start <work-item>
  --repos <group/repo,...>`. Behaviour change: `gojo clone` now exits 1, and
  prints `setup reported problems` instead of `ready:`, when its setup step
  fails (for example mandatory plugins and no APM, or an install that failed);
  `--no-setup` keeps the old clone-only behaviour. On a terminal with no flags
  the questions are the team name, `Continue? [Y/n]` and the one install
  question (three Enters).
- `gojo start --title TEXT` (alias of `-m`) names the task; without one, an
  Azure Boards or GitHub work item's own title is read with `az` or `gh` when
  they are installed and signed in (best effort, one line of printable text,
  8 s limit; `GOJO_TITLE_LOOKUP=0` turns it off).
- `gojo doctor` warns, and `gojo setup` (with `--install-tools`, or a yes on a
  terminal; `gojo clone` asks within its one question) installs, the
  `azure-devops` extension of `az` for a workspace with Azure DevOps
  repositories. The command is fixed: `az extension add --name azure-devops --yes`.
- `gojo task` prints a runtime deprecation warning (removal in 0.40.0; use
  `gojo start`, `gojo status`, `gojo finish`).
- Main clones follow origin. In a workspace with a `teamName` (or
  `repositories.follow: "origin"`), `gojo start`, `gojo sync`, `gojo repo update`
  and a throttled background refresh at session start fast-forward the main
  clones; a dirty, diverged, wrong-branch, pinned (`"pinned": true`) or busy
  (`index.lock`) clone is skipped and reported, never touched. Fetches run in
  parallel and non-interactively. A followed clone ahead of `domain.lock.json`
  is no longer reported as drift and the `next: gojo sync --update-lock` reminder
  is gone for it; `sync --frozen` still enforces the lock. `gojo status` and
  `gojo doctor` show when the clones were last current and name
  authentication failures (`ssh-add`). `repositories.follow: "lock"` or
  `GOJO_FOLLOW=0` keeps the old behaviour; `GOJO_AUTO_UPDATE_MINUTES=0` turns
  the session-start refresh off. Behaviour change: an existing workspace that has a
  `teamName` now follows origin by default.
- `gojo autoupdate on|off|status`: optional launchd agent (macOS) or systemd
  user timer (Linux) that runs the same update for every registered workspace.
  The agent guard denies `autoupdate on`.
- Downgrade note: source acceptances are stored as `trustedBy: source`; an older
  gojo reads such a row as malformed and asks once.

## [0.34.0] - 2026-12-17

### Added
- `gojo sync` and `gojo setup` can install the official `gojo@gojo` Claude
  Code plugin after the workspace trust check. Interactive runs ask first;
  automation must pass `--install-plugin` (`-y` alone never installs it).
  Installation uses Claude's own CLI without `--yes`, verifies that the plugin
  is enabled, and falls back to standalone skills and hooks when it cannot
  complete. `--no-plugins`, `--no-agents` and `--frozen` skip the offer. A
  deleted local gojo marketplace registration is removed through Claude's CLI
  and the GitHub install retried; a live or different source is left alone.
- `docs/reference/plugin.md`: one page for the Claude Code plugin (install,
  update, skills and hooks it carries, how it relates to standalone copies in
  `~/.claude/skills` and in a workspace, removing duplicates, troubleshooting).


## [0.33.0] - 2026-12-17

### Added
- `domain.json` repositories can declare `testTimeoutSeconds` (1 to 86400) to
  replace the 120 second limit for their `test` command in
  `gojo finish --apply`. A test still running at the limit fails with
  `timeout after <n> s; raise testTimeoutSeconds in domain.json` and changes
  nothing.

### Fixed
- The gojo Claude Code plugin hooks no longer block every tool in every session
  when Claude Code starts without gojo on its PATH (for example an editor
  opened from the Dock). Each hook now runs a bundled POSIX `sh` launcher
  (`hooks/gojo-hook.sh`) that finds gojo and its node on PATH, in the usual
  install directories or at `GOJO_BIN`. When gojo cannot be found, guarded
  tools are blocked only inside a gojo workspace, with a `SessionStart` note
  saying why, and the hooks do nothing elsewhere. On Windows the plugin hooks
  need Git Bash (Claude Code's default shell for hooks); without it, use
  `gojo hooks install`.

### Security
- Repository `test` commands are part of the workspace trust surface.
  `gojo trust --show` lists them under *Repository tests*, and
  `gojo finish --apply` runs a declared test only when this machine's trust
  record holds exactly that command for that repository. A new or changed
  command, for example one pushed to the shared `domain.json`, stops
  `--apply` before any test runs, naming it and `gojo trust`. Finish never
  prompts and has no `--trust` flag, and the agent guard (plugin and
  standalone hooks) denies an agent's `gojo trust` and `--trust` inside a
  workspace, so an agent cannot accept the change; `gojo trust --show` and
  `--revoke` stay allowed. The `gojo:task-finish` skill tells the agent to
  hand the review to the user.
  Migration: a workspace that declares `test` commands asks for trust once
  more after the upgrade (on the next `gojo sync`, `gojo setup` or
  `gojo mcp up`, or `gojo trust`). An older gojo reading a trust record
  written by this version treats it as malformed and asks again.

## [0.32.0] - 2026-12-16

### Added
- `gojo metrics [--json] [--since YYYY-MM-DD]` (maintainer command) summarizes
  one workspace from its local task records and a local guard-block counter:
  task and repository lifecycle counts, apply and pull-request counters,
  cleanup completion, median start-to-first-PR and start-to-merge hours, and
  guard blocks by category. It is read-only and offline and prints no task id,
  title, user, URL, branch or repository name; the JSON carries `schema: 1`.
- `gojo help` now lists the commands members use day to day;
  `gojo help --maintainer` lists the maintainer, experimental and internal
  commands, and `gojo help --all` lists everything.
- `--strict` (or `GOJO_STRICT=1`) for `gojo new`, `setup`, `sync` and `doctor`:
  actionable warnings exit 1 after the work completes, with one `strict:`
  summary on stderr. Local file and Git provenance notices stay informational
  and a hard failure is never replaced. `GOJO_STRICT=0` or empty means off; any
  other value is an error.
- `gojo doctor --offline` runs only local checks: SSH hosts are listed as
  `SKIP ... (offline)`, and a Git profile counts only when its locked commit is
  cached (otherwise a `SKIP` plus a `FAIL` that says to run `gojo setup`
  online). `gojo doctor --json` gains `skipped` and `strict: {enabled, warnings}`.
- `domain.json` repositories can declare `test` (a command) and `reviewers`.
- `gojo sync --commit` makes the local, path-limited commit for submodule
  registration and removal; it never pushes.
- The gojo Claude Code plugin now ships the gojo hooks as well as the skills.
  gojo detects the enabled plugin through `claude plugin list --json`, and
  `gojo skills install`, `gojo hooks install` and `gojo sync` stop installing
  the standalone copies so nothing is registered twice.
- `scripts/provider-smoke.sh` and the manual `provider-smoke.yml` workflow
  exercise start, `finish --apply --draft`, a resumable second apply and
  closing the pull request against a real sandbox repository. It has not yet
  been run against a live provider.
- CI: the shell suites now also run on macOS; a plugin-validate job runs
  `claude plugin validate --strict`; `plugin-evals.yml` and `provider-smoke.yml`
  run only by manual dispatch in protected environments. The publish workflow
  runs no paid eval.

### Changed
- `gojo finish --apply` runs every declared repository `test` in merge order
  before the first push; a failure leaves branches, pull requests and the task
  record untouched, and a repository without a declared test is reported as not
  declared. Declared `reviewers` are requested on new pull requests. Multi-repo
  pull requests are created as drafts and marked ready once every sibling
  exists and is linked (`--draft` keeps them drafts). Work items link as
  `AB#n` plus `--work-items` on Azure DevOps and as a non-closing `Related:`
  reference on GitHub. Descriptions carry managed changes, tests and sibling
  sections that preserve text you add. Progress is recorded after each
  repository, so a rerun continues from the last completed step and never
  opens a duplicate pull request.
- `gojo finish --cleanup` also handles squash merges, accepting the provider's
  merged pull request only when it was merged at exactly the worktree's current
  commit. It shares the same per-task lock as `--apply`, and records a
  provider-reported merge at the worktree's current commit in the task record,
  even when it keeps the worktree, so `gojo metrics`
  cleanup completion includes merged-but-kept repositories once gojo has
  observed them; metrics makes no provider call and tasks never checked still
  lack merge data.
- `gojo sync` stages submodule registration and removal without committing;
  use `gojo sync --commit` to commit them locally.
- `gojo mcp status` reports package status for the routes the workspace
  selects instead of the whole catalog, and shows the client-auth setting.

### Deprecated
- The legacy `gojo task` command has a planned removal target of 0.40.0. It
  still works and prints no runtime warning; use `gojo start` and
  `gojo finish`.

### Fixed
- Azure DevOps `gojo finish --apply` reuse calls `az repos pr show` and
  `az repos pr update` with `--org` only; `--project` stays on list and create.
- A reused pull request draft whose origin gojo does not know is left a draft,
  and `finish --apply` warns you to review it and mark it ready manually.
- The `gojo metrics` apply counters `resumed` and `resumeRate` are now
  `tasksRepeated` and `repeatApplyRate` (record field `repeatApplies`; older
  `activity.resumes` values still count). They count tasks with a mutating
  apply after the first, including retries and review fixes, and do not claim
  interrupted-run recovery.
- Claude Code `headersHelper` commands now name a stable PATH `gojo` (and
  `node`) when one resolves to the current installation, so a Homebrew upgrade
  does not leave them pointing at a removed versioned path. `gojo doctor`
  reports a generated helper whose gojo script no longer exists and says to
  run `gojo mcp clients` or `gojo sync` to regenerate it.

### Security
- Gateway client authentication is on by default: every route request needs
  the per-install Bearer token. `GOJO_MCP_REQUIRE_TOKEN=0|false|no` opts out
  for a loopback gateway, a non-loopback gateway always requires it, and an
  unrecognized value is an error. Claude Code's `.mcp.json` gets a
  `headersHelper` command that reads the token file at connect time (the token
  is never written to it), Cursor and Claude Desktop keep mode 0600 entries
  with the token, and Codex uses `bearer_token_env_var`. Entries gojo wrote
  earlier are upgraded in place and the previous Cursor or Desktop file is
  copied to `<file>.bak`. `gojo doctor` and `gojo mcp status` show the setting.
  Migration: nothing to do when you use `gojo mcp clients` or `gojo sync`; a
  client you configured by hand must send `Authorization: Bearer <token>`, or
  set `GOJO_MCP_REQUIRE_TOKEN=0` and run `gojo mcp restart`.
- The agent guard denies Read, Edit and Write of the gateway token file and
  Bash commands that name it or run the internal `gojo mcp token` helper.
- The PreToolUse guard covers the `Monitor` tool with the same rules as Bash,
  in the plugin hooks and in the hooks that `gojo hooks install` and
  `gojo sync` write (an existing install gets the new matcher on its next
  `gojo sync` or `gojo hooks install`). Guard denials are counted in a local
  0600 file (time, tool and category only) for `gojo metrics`.

### Documentation
- The README is now a member quickstart: install, clone and trust, setup,
  `gojo start`, `gojo status`, `gojo finish` and `gojo doctor`. All of the
  previous README material moved, unshortened, into topic pages under
  `docs/reference/` (start at `docs/reference/index.md`); the CI page describes
  the four workflows (suites on Ubuntu and macOS, plugin validation, and the
  manual plugin-eval and provider-smoke workflows). The `Deprecation policy` heading stays in the README and links to the
  new `docs/deprecations.md`.
- `docs/deprecations.md` sets the planned removal target of the legacy
  `gojo task` command to 0.40.0. This is a documented target only; the command
  still works and prints no runtime warning.
- `SECURITY.md` now inventories every write gojo makes outside the workspace
  (config home, credential store, state directory, tool installs, SSH keys,
  `~/.ssh/config` and `known_hosts`, Cursor, Claude Desktop, Codex and Claude
  Code configuration, hook, skill and plugin files, APM, backups, background
  processes and remote pushes), each labeled default, consent, command or
  declared. It also replaces the outdated statement that shared profiles are
  not gated by a trust prompt, documents that gateway client authentication is
  on by default (opt-out `GOJO_MCP_REQUIRE_TOKEN=0`) with how each client
  receives the token, the plugin detection call and the local guard-block
  counter, and lists the defaults that are not hardened yet.
- Process documents for maintainers under `docs/maintainers/`: the weekly
  release train and member note, written 1.0 criteria (frozen command surface,
  lock format, config schema, migration notes for pre-1.0 breaks), the
  second-reviewer policy for trust, hooks, finish and MCP changes, and a pilot
  measurement guide built around `gojo metrics`.
- `docs/reference/ci.md` and `docs/maintainers/release-train.md` document
  `scripts/provider-smoke.sh` and the manual `provider-smoke.yml` workflow
  (start, `finish --apply --draft`, a resumable second apply, closing the pull
  request and finding it again), including its variables, secrets and the
  `GOJO_SMOKE_CONFIRM=mutate-sandbox` confirmation. The smoke test has not yet
  been run against a live provider.
- The MCP reference pages (`docs/reference/mcp.md`, `docs/mcp-clients.md`) and
  the agent reference describe client authentication as on by default, the
  `headersHelper` used for Claude Code, the Monitor guard, and plugin
  detection; the `sync` pages say submodule changes are staged and
  `gojo sync --commit` commits them locally.

## [0.31.0] - 2026-12-16

### Added
- The MCP gateway now loads gojo's bundled base catalog, the active
  environment's catalog and the workspace's `.gojo/mcp/catalog.json`. A unique
  route keeps its name; on a collision, the higher-precedence definition keeps
  the plain name and the others get deterministic source-prefixed aliases (with
  numeric suffixes when needed). No route is silently overwritten and no
  “latest” version is guessed. `gojo mcps` reports the catalogs and aliases.
- `gojo mcp use --all` now selects every route across those catalogs. The old
  behavior remains as `gojo mcp use --declared`. Client registration, manifests
  and gateway selection all use the same unique one-segment names, and
  unconfigured routes still report their missing credentials.
- Codex is now a first-class MCP gateway client. `gojo mcp clients` adds native
  streamable-HTTP routes to `${CODEX_HOME:-~/.codex}/config.toml`, preserving
  comments and unrelated TOML and reporting conflicting entries instead of
  overwriting them. With optional client auth enabled, Codex receives the
  `GOJO_MCP_GATEWAY_TOKEN` environment-variable name rather than the token
  itself. `gojo mcp move` also discovers direct Codex servers, keeping bearer
  and environment-header references intact when moving them into a catalog.

## [0.30.0] - 2026-12-14

### Added
- The gojo Claude Code plugin. This repository is its marketplace:
  `claude plugin marketplace add gouravb20/gojo`, then
  `claude plugin install gojo@gojo`. All ten bundled skills ship as
  `/gojo:workspace`, `/gojo:task-start`, ... `/gojo:setup` in every session,
  including ones started inside a task worktree or main clone. `plugins/gojo`
  and `.claude-plugin/marketplace.json` are generated from `skills/` by
  `scripts/build-plugin.mjs` and carry the package version; the plugin suite
  and the release gate fail when they are stale. `claude plugin validate
  --strict` passes for both manifests.
- Nine plugin eval cases in the `claude plugin eval` format
  (`plugins/gojo/evals/`) covering orientation, `gojo start`, the `gojo finish`
  plan/apply/cleanup flow, legacy tasks, doctor, repo onboarding, setup and the
  outside-a-workspace stop. They are read-only, and the command contract
  checker verifies every command they name against the real CLI.

## [0.29.0] - 2026-12-14

### Added
- `gojo finish <task> --cleanup` runs after the PRs are merged. For each
  repository whose PR is merged at the worktree's current commit it removes the
  clean, fully pushed task worktree and its merged local branch, records the
  cleanup in the task record, and marks the task merged once every repository
  is done, so it leaves `gojo status` `tasks.active`. Open, unknown, dirty or
  unmerged repositories are kept and reported (exit 1); notes, remote branches
  and main clones are never touched. The read-only plan now lists a `cleanup`
  action for merged repositories and shows cleaned ones as `cleaned`.
- The `gojo-task-finish` skill now covers the whole flow for `gojo start`
  tasks: `gojo finish` plan, `--apply`, tests, merge, `--cleanup`.

## [0.28.0] - 2026-12-14

### Fixed
- Agent skills and generated workspace guidance now use commands the CLI
  actually accepts: the invalid `gojo status <id>` and two-argument
  `worktree context-path` examples are corrected. Generated guidance now
  describes `gojo finish` accurately as a dry run, and `gojo-task-finish`
  distinguishes `gojo start` records from legacy task tiers,
  so new tasks no longer fall through to `gojo task status/note/done`.

### Added
- `gojo finish <task> [--json]` builds a read-only shipping plan for a
  `gojo start` record. In merge order it reports worktree paths and branches,
  dirty state, commits ahead of base, upstream/unpushed counts, existing GitHub
  or Azure DevOps PRs (read-only `gh`/`az` lookups), and structured next actions.
  Missing or wrong worktrees, dirty state and unavailable PR tooling block the
  plan; tests are explicitly not run, and nothing is pushed, created, written
  or removed.
- `gojo finish <task> --apply` re-checks that plan, then pushes each recorded
  branch and opens one linked PR per repository for the recorded base branch.
  Cross-repo PR descriptions name the merge order and every sibling PR, and the
  links are written into the task record so a later run reuses them. Apply
  refuses a blocked, dirty, diverged or untrusted plan, never force-pushes,
  merges or removes a worktree, and only uses documented `gh`/`az` calls with
  dynamic Azure extension installs disabled. `--push` and `--cleanup` remain
  unsupported.
- A command-contract suite checks skills, runbooks, README examples, compound
  shell commands, `$(gojo ...)` substitutions and the generated CLAUDE.md block
  against the real registry, option usage and CLI arity rules. Negative fixtures
  prove it catches drift, and a real `ADO-1234` record checks task-ID resolution.

## [0.27.4] - 2026-12-10

### Added
- A Git host that ssh has not seen yet no longer fails the SSH check with
  "host key not trusted yet". gojo asks `ssh-keyscan` for the key, shows its
  SHA256 fingerprint, and appends it to `~/.ssh/known_hosts` after a yes on a
  terminal or with `--accept-host-keys` (`gojo setup`, `gojo init`, `gojo clone`
  and `gojo sync`). Without a terminal or the flag nothing is written and the
  command to run is named. A host already in `known_hosts` is never rescanned
  or overwritten, so a changed key stays the alarm ssh means it to be.

## [0.27.3] - 2026-12-10

### Added
- A check in an environment's `gojo.json` can carry a `fix` command. When the
  check fails, `gojo setup` offers to run the fix, with the same consent as a
  tool install (a yes on a terminal, or `--install-tools`, which never counts
  on its own in a script without it), runs the check again, and reports a fix
  that leaves it failing. The fix is part of the trust review, so editing it
  asks before anything runs. This is how an environment can configure a
  registry or a login step instead of only describing it.

## [0.27.2] - 2026-12-10

### Changed
- A mandatory plugin that cannot be installed (a registry login is still
  missing) is now a warning, not an error that ends the run. The other
  plugins and the rest of the workspace are still set up; the warning names
  the plugin and its hint, the exit code stays 1 so a script can tell the
  setup is incomplete, and `gojo doctor` reports the plugin until it is
  installed.

### Fixed
- An error that reaches the top level as a thrown error (not only one printed
  directly) now has the same bold red `error:` prefix on a terminal.

## [0.27.1] - 2026-12-10

### Changed
- Declared repositories are cloned in parallel, 24 at a time
  (`GOJO_CLONE_JOBS=N` sets 1 to 32; 1 clones one after another), and
  blobless: full history, with file contents downloaded only for the checkout.
  `GOJO_FULL_CLONE=1` makes full clones. A failed clone is retried once. A
  repository that still fails no longer stops the others: every failure is
  reported at the end, and running the same command again clones only what is
  missing. With a terminal and no ssh-agent, repositories are still cloned one
  at a time, so each key passphrase prompt stays readable. Submodule
  workspaces initialise their submodules with the same number of jobs.

### Fixed
- A mandatory plugin from Git no longer downloads its repository's whole
  history. gojo fetches the one commit it needs and checks out only the
  plugin's folder (plugins from the same repository share the source). The
  locked plugins of a fresh clone are fetched at the same time. archify's
  repository carries 2 GB of history: its fetch took 18 minutes and now takes
  seconds.

## [0.27.0] - 2026-12-10

### Added
- A pin is now made exclusive instead of only warning about it. `IdentityFile`
  lines accumulate across every matching entry, so `IdentitiesOnly yes` alone
  still let a `Host *` entry offer its key to a pinned host. gojo finds the
  entry responsible, including in `Include`d files, shows the exact lines, and
  after a yes edits only that entry: the line is commented out and the key is
  re-offered to the hosts that still need it (`Host *` becomes
  `Host * !github.com !ssh.github.com`), leaving every other option in place.
  Each edited file keeps its mode and is first backed up under
  `~/.local/share/gojo/ssh-config-backups/`, outside `~/.ssh` where an
  `Include` glob would read the backup. An entry that offers its key to both
  GitHub and Azure DevOps gets a single edit that negates every pinned host.
  `Match` blocks, `Host` lines that already negate patterns, and entries inside
  a conditional `Include` are reported with their lines (with or without a
  terminal) and never edited. An edit that would drop a key created in the
  same run waits until that key is registered. Without a terminal or a yes,
  nothing changes. A reused key must have the type the provider needs, which
  gojo reads from its public half. Quoted `IdentityFile` paths and trailing
  comments on `Host` lines are handled.
- `gojo setup` finds tools that installers put in `~/.local/bin` when the
  shell's `PATH` lacks it (root in a fresh container), both for the check and
  for the plugin installs after it.
  On Linux, when you agreed to installs or passed `--install-tools`, it adds a
  marked block to `~/.profile` and `~/.bashrc` that puts `~/.local/bin` on
  `PATH`. Otherwise it prints the line to add.
- Running as root without `sudo` (a bare container), the `sudo` in a declared
  install command is passed through, so vendor one-liners work unchanged,
  including `sudo NAME=value cmd`. `sudo -u <other user>` is refused rather
  than run as root. Without a terminal, installers read `/dev/null` and get
  `DEBIAN_FRONTEND=noninteractive`, so a question ends the install instead of
  hanging it. Every install runs in a scratch directory, so files a vendor
  installer downloads (the JFrog one leaves `./jf`) never land in the
  workspace.
- The JFrog CLI (`jf`) and `cursor-agent` (the Cursor CLI, macOS and Linux;
  a workspace tool) join the known tool catalog that `gojo init-profile`
  reports.
- Every gojo command also looks for tools in `~/.local/bin`, after the
  directories on `PATH`. `gojo doctor`, `gojo sync` and `gojo setup` therefore
  agree on what is installed.
- `gojo doctor` lists each declared tool, with its path or a warning when it
  is missing. It only looks the tool up on `PATH` and never runs a declared
  command.
- A mandatory plugin can carry a `hint` in `plugins.json`. gojo prints it when
  that plugin fails to install, for example to say which registry login it
  needs.

### Changed
- `gojo setup`, `gojo clone` and `gojo init` no longer create a new SSH key
  when you already have one a provider can use. Each provider keeps its own
  pin, but the key it names is now the first that exists: the dedicated key
  (`~/.ssh/id_ed25519_github`, `~/.ssh/id_rsa_azure_devops`), a key your ssh
  config already names for the host, the usual `~/.ssh/id_ed25519` (GitHub) or
  `~/.ssh/id_rsa` (Azure DevOps), or another local key of the right type -
  with a choice when several fit. Only a machine with no suitable key is
  offered a new one, so a container that already has `id_ed25519` and `id_rsa`
  gets both providers pinned without generating anything.
- `gojo setup` exits 1 when an install it attempted failed or left the tool
  missing, and when the mandatory plugins did not all install. The rest of
  setup still runs first, so one bad tool no longer hides the others.
- One mandatory plugin failing no longer stops the rest. gojo tries every
  plugin and the marketplace registration, reports each failure, then fails
  once at the end.
- The first sync of `gojo clone` (and `gojo init`) stages and trusts the
  mandatory plugins but leaves their install, and the workspace's APM skills,
  to `gojo setup` when APM is not installed yet. Before, a fresh machine's
  clone stopped half way. `gojo setup` now installs the workspace's APM skills
  too. A later `gojo sync` still requires APM.
- `gojo clone` ends by pointing at `gojo setup`, with `--install-tools` when
  a declared tool is missing, instead of `gojo doctor`.
- `gojo setup` installs the plugin commits that `domain.lock.json` pins, as
  `gojo sync` does. When the lock no longer matches `plugins.json` it warns
  and installs the declared refs. Any other staging failure stops setup.
- The catalog's Unix one-liners run in `bash -c` rather than a login shell.
  A login profile can reset `PATH`, as Debian's `/etc/profile` does for root.
- On Linux the catalog installs `gh` with `curl` (base images often lack
  `wget`) and `apm` with `pipx install apm-cli`. APM's own installer refuses
  root and downloads GitHub release assets, which proxies often block.
  Catalog one-liners run with `pipefail`, so a failed download fails the
  install.
- A stale lock names what changed: the local source paths whose content hash
  moved, or the profile directory. It also notes that untracked, non-ignored
  files count.

### Fixed
- With more than one Git (`git-subdir`) mandatory plugin, each install no
  longer uninstalls the ones before it. Before, cleanup removed every other
  staged plugin from APM, so only the last one stayed in `~/.claude/skills`
  and `gojo doctor` failed the others. Now only stage entries that no current
  plugin uses are removed.
- `gojo clone --user NAME` (and `gojo init --user NAME`) selects
  `NAME/<os>` as the user branch and remembers the name, as `gojo new` does.
  Before, the first branch selection ignored `--user` and used the stored
  username.
- `gojo setup --no-mcp` no longer fails the mandatory plugins with "changed
  after it was trusted in this run". The re-check before installing them
  ignored `--no-mcp`.

## [0.26.0] - 2026-12-09

### Added
- A session started in a worktree that belongs to a `gojo start` task now gets
  the task as context: the work item and its link, this repository's place in
  the merge order, and the sibling worktrees with their paths (yours to edit;
  `repos/` never is), plus how to ship. `gojo status` shows the same block in
  place of the bare worktree line, and a worktree without a record is unchanged.
- `gojo status --json` reports cross-repo task records under `tasks.active`
  (id, title, branch, status, work-item URL, repositories and merge order). The
  older task tiers moved to `tasks.legacy` so both shapes stay readable, and
  `tasks.invalid` counts unreadable record files, which are skipped instead of
  failing a session.
- The managed CLAUDE.md block tells agents to start with `gojo start` and that
  sibling task worktrees are theirs to edit. `gojo-task-start` and
  `gojo-cross-repo-change` now describe `gojo start` (min-gojo 0.26.0).

## [0.25.1] - 2026-12-09

### Fixed
- On macOS gojo no longer hands the gateway a Homebrew `node@24` that cannot
  run. It picked the path just because the file existed, and a `node@24` left
  behind by a formula upgrade crashes with `dyld: Library not loaded`; the
  gateway treats an explicit `GOJO_MCP_NODE` as authoritative, so every MCP
  route with a Node range was refused with "GOJO_MCP_NODE is 0.0.0" instead of
  falling back to the working Node on `PATH`. The path is now used only when
  it runs and reports 24.x; otherwise gojo says why and leaves the choice to
  the gateway.

## [0.25.0] - 2026-12-09

### Changed
- GitHub and Azure DevOps each get their own SSH key, and ssh is told to use
  them that way. Before, a workspace that used both got one shared RSA key
  (`~/.ssh/id_rsa`) and nothing configured ssh, so every host was offered
  whatever keys were around. `gojo init`, `gojo setup` and `gojo clone` now
  create `~/.ssh/id_ed25519_github` for GitHub and `~/.ssh/id_rsa_azure_devops`
  for Azure DevOps, and put one marked block per provider at the top of
  `~/.ssh/config` (`IdentityFile` plus `IdentitiesOnly yes`), so `github.com`
  is offered only the GitHub key and `ssh.dev.azure.com` only the Azure DevOps
  key. Each key and each config entry is asked for on a terminal (default no);
  `--create-ssh-key` answers both. Without a terminal it still never creates a
  key, but it can add the config entry for a key that already exists.
- Your `~/.ssh/config` is kept exactly as it was below the new blocks (backed
  up once as `config.gojo-backup`, mode kept, a symlink followed), a block that
  exists is never rewritten, and a host your own config already gives a key is
  left alone. Keys you already have (`id_rsa`, `id_ed25519`) are not touched or
  reused. Hosts that are neither GitHub nor Azure DevOps keep sharing
  `~/.ssh/id_<type>`; an environment's `ssh` block still sets the key type.
- The SSH access check names each host's own key and the config lines to add,
  says when a key exists but ssh is not set to offer it, and shows only that
  host's public key when a host rejects it.

## [0.24.0] - 2026-12-09

### Added
- `gojo start <work-item> --repos group/repo,...`: one command begins a change
  that spans several repositories. It creates a task worktree for each
  repository on one shared branch, writes a machine-local task record with the
  merge order and the work item, and prints a launch line that opens the
  sibling worktrees alongside the first one. Everything is checked before
  anything is created; a failure rolls back what the run created and writes no
  record, so re-running fills only what is missing. `ADO-123`/`AB#123` link to
  the Azure Boards work item of the workspace's own organization and project,
  `owner/repo#123` and `#123` to the GitHub issue. `--order` restates the merge
  order; `--branch`, `--base` and `--locked-base` pass through to the worktree
  creation; `--json` prints the record. Task records live under
  `.gojo/context/tasks/`, which stays out of git, and `gojo foreach --task`
  resolves them too.
- Worktree markers record the task id of the `gojo start` that created them,
  and `gojo worktree whoami` reports it.

### Changed
- `gojo task` is labelled legacy in the help (it still works; `gojo start` and
  `gojo worktree` are the commands being built on).

## [0.23.1] - 2026-12-09

### Changed
- `gojo sync` keeps the workspace's `domain.schema.json` and
  `domain.lock.schema.json` current. Before, a copy was written once by `new`
  or `init` and never updated, so an older workspace showed valid keys as
  errors in editors. A copy that differs from the bundled schema is refreshed
  and the sync says so; `--frozen` never rewrites an existing copy, and a
  deleted copy is restored. A refreshed copy records the gojo that wrote it in
  a `$comment`; a gojo older than that leaves the file alone, so teammates on
  different versions do not overwrite each other. `gojo doctor` warns (never
  fails) about a missing or out-of-date copy. Commit the refreshed file.
## [0.23.0] - 2026-12-09

### Changed
- SSH keys are never created silently. `gojo setup`, `gojo clone` and
  `gojo init` ask on the terminal before creating one, defaulting to no;
  `-y` does not answer the question, and a run without a terminal never
  creates a key. SSH preflight still gives manual setup instructions.
- `ssh-keygen` always runs on the terminal, so you can set a passphrase: the
  command is no longer given `-N ''` to create a key with an empty one.
- Profile names no longer set a key type. The key type follows the
  environment's `ssh` block (`{ "keyType": "rsa", "bits": 4096 }` in its
  `gojo.json`), else the Git host (Azure DevOps: RSA-4096; GitHub and others:
  ed25519). An unknown `--profile` no longer has a special-case exemption.

### Added
- `--create-ssh-key` on `gojo setup`, `gojo clone` and `gojo init`: answers
  the key question with yes without asking. It still needs a terminal, because
  `ssh-keygen` asks for the passphrase there.

## [0.22.0] - 2026-12-09

### Security
- Declared `tools` are part of the trust review. Each tool's `check` and
  `install` commands, from the environment's `gojo.json` and the workspace's
  `domain.json` (the workspace entry replacing an environment entry of the
  same name), are listed by `gojo trust --show` and hashed into the trust
  record, so an edited command asks again before `gojo setup` runs or installs
  anything. Before, a tool edit after trust was installed without a review,
  and a workspace that declared only tools was never asked about. Workspaces
  and environments that declare tools ask for one review after upgrading.
- `gojo init-profile` no longer runs a shared (workspace) environment's own
  `check` commands until that workspace is trusted; such tools are reported
  as `not checked`, and catalog tools are probed with the catalog's own check.

### Changed
- Installing declared tools asks a question that defaults to no, and `-y`
  never answers it: a run without a terminal only prints the install commands.
  `-y` stays the way to skip routine questions; it no longer changes the
  machine.
- The README deprecation policy applies from 1.0; until then a minor release
  may rename or remove a command, flag or config key (listed under
  **Breaking** or **Removed**).

### Added
- `gojo setup --install-tools`: install the missing declared tools without
  asking, with or without a terminal (containers, CI). It is still behind the
  trust review and is only valid with `gojo setup`.

## [0.21.1] - 2026-12-08

### Added
- Colored terminal output: `==>`, `warning:` and `error:` prefixes and the
  doctor/profile `ok` / `FAIL` / `WARN` status rows are colored when the stream
  is a terminal, and stay plain text in a pipe or a redirected log. `NO_COLOR`
  (any non-empty value) turns it off, `FORCE_COLOR=1` turns it on for a pipe
  and `0` off; both are listed in `gojo help --all`.

## [0.21.0] - 2026-12-08

### Added
- An environment can now declare the command-line tools it needs in a `tools`
  list in its `gojo.json` (`{name, check, install?, hint?}`). `gojo setup`
  installs the missing ones after one confirmation; `-y` accepts, including on
  a run without a terminal so containers and CI get the tools, while a
  non-interactive run without `-y` only prints the install commands. `gojo
  sync` and `gojo init` never install tools. `install` is one argument array
  for every platform or an object keyed by `darwin`/`linux`/`win32`, and only
  this platform's command runs. Tools without an install for this platform and
  failed installs stay warnings. `gojo profile validate` checks the shape.
  A workspace can declare `tools` in `domain.json` as well (same shape); they
  are installed with the environment's, and a workspace entry replaces the
  environment's entry of the same name — the place for a team's coding agent
  CLI. A `domain.json` with `tools` needs this gojo version or later.
- `gojo init-profile` detects this machine's CLIs (`git`, `gh`, `az`, `apm`,
  plus whatever the source environment declares, which is how an
  organization's own internal tools get in; `claude` and `cursor` are reported
  as workspace tools and never written into an environment) and the MCP
  servers you configured yourself in your clients (user scope: Claude Code,
  Cursor, Claude Desktop — never a workspace's). Without a name it only
  reports, with `--json` for scripts; with a name it creates
  `.gojo/profiles/<name>` from the current environment, writes the tools with
  their per-platform install commands and asks which of your MCP servers move
  into its catalog (`--mcp a,b|all|none` chooses without asking; `-y` alone
  moves none). Nothing is installed and the workspace's environment is not
  switched.
- `gojo mcp move <name...>` moves an MCP server you configured directly in a
  client into the active environment's catalog, where the gateway serves it:
  the gateway belongs to the user and the environment, not to one workspace.
  `--from user` (the default) reads your user-scope client configs, `--from
  workspace` this workspace's own (`.mcp.json`, Cursor's project file, Claude
  Code's per-project entries). Credential values — env values, an
  Authorization or other header, URL userinfo, token query parameters and
  credential argv flags — go to `~/.gojo.json` (mode 0600) and the catalog
  keeps only `${VAR}` references. The route is enabled for you on this machine
  (`domain.local.json`, not the shared `domain.json`), and the hand-made
  client entries are removed after a timestamped backup of each file (asked on
  a terminal, `-y` accepts, never without a terminal) so the gateway's route
  replaces them. Bundled and Git-pinned environments are read-only and refused
  with the command that copies one into the workspace. Bare, it lists what can
  be moved.
- `gojo mcp manifest` prints one combined JSON description of the gateway's
  routes (kind, required variable names, enabled on this machine, configured),
  with `--all` for the whole catalog and `--out FILE` to write it. The same
  manifest is written to `<state>/mcp/manifest.json` whenever clients are
  registered, so other tooling can detect the MCP servers without starting the
  gateway. Credential values are redacted everywhere: URL userinfo and query
  tokens, argv credential flags, `KEY=VALUE` entries and any value held in the
  local credential store never appear.
- A running gateway serves that manifest at
  `http://127.0.0.1:<port>/manifest.json` (alias
  `/.well-known/gojo-mcp-manifest.json`), byte for byte from the file gojo
  wrote, with `Cache-Control: no-store`; it is refreshed before every gateway
  start and on each client registration, and needs the same bearer token as
  the routes when client auth is on. `gojo mcp status` shows the URL.

## [0.20.0] - 2026-12-08

### Changed
- Git-sourced plugin repositories (and an APM marketplace repository) are now
  part of the SSH preflight, so a private GitHub plugin repo gets the same key
  creation and access check as the workspace before the fetch, instead of a
  raw `git clone` failure. `--no-plugins` skips those probes.

### Added
- Interactive `gojo clone`, `gojo new`, `gojo init`, `gojo setup` and
  `gojo mcp use` now offer to enter each selected connector's missing
  credentials right after the route choice, instead of only printing
  `run gojo add-mcp <name>`. One hidden prompt per variable, blank to skip;
  values go to `~/.gojo.json` (mode 0600), never to `domain.json`. Without a
  terminal or with `--yes` nothing is prompted. Routes still unconfigured can
  be left out of the workspace for now (a question, default keep), which only
  changes the machine's own selection. Secret entry now uses raw-mode input,
  so values are not echoed by the terminal or by readline redraws.
- When a Git host rejects the SSH key that exists, the preflight now prints the
  public keys in `~/.ssh` (`id_*.pub` only) so they can be copied to the host's
  keys page, instead of only saying where to paste one.

### Fixed
- The SSH preflight no longer reports Azure DevOps as unreachable. Azure DevOps
  authenticates and then refuses the shell request, exiting 255 with
  `shell request failed on channel 0`; that is a successful login, not a
  network error.
- `gojo clone` and `gojo init` create the SSH key the cloned workspace's
  environment needs before the sync runs, so hosts the workspace adds (a GitHub
  plugin or marketplace repository) get a key instead of failing the fetch.
- The hidden credential prompt switches the terminal to raw mode before the
  prompt is printed, so a value typed (or pasted) the moment the prompt appears
  is not echoed to the terminal, the scrollback or a recorded session.

## [0.19.1] - 2026-12-08

0.19.0 was never published: its publish run was stopped by a hanging test, so
this release carries its changes.

### Changed
- `gojo clone` asks for the team name first (`--team NAME` skips the
  question). The team is the shared branch and the workspace directory
  (`<gojo home>/<team>`), and only that branch is fetched
  (`git clone --branch <team> --single-branch`). An explicit directory still
  wins. Without a terminal and without `--team` it keeps using the repository
  name and the repository's default branch, so scripts do not break.
- `gojo init` asks for the team name too when it creates a new `domain.json`
  (default: the directory name; a directory that already has one is registered
  as it is, and the deprecated `init <url>` never asks), and `gojo new` without
  a name uses the team as the directory name, so `new` and `clone` agree.

## [0.18.1] - 2026-12-08

### Changed
- `gojo clone` and `gojo setup` choose the SSH key type from the Git host when
  the environment names no policy: Azure DevOps gets an RSA key
  (`ssh-keygen -t rsa -b 4096`, `ssh-rsa`), GitHub and other hosts ed25519.
  The failure advice follows the same rule.

## [0.18.0] - 2026-12-08

### Changed
- `gojo clone` now prepares SSH before the first fetch. When the URL is an SSH
  remote, it creates the key if the environment it uses (`--profile`, else this
  machine's default environment) declares a key policy and none exists, prints
  the public key, then probes the host. A missing or rejected key stops the
  clone before anything is fetched, with the fix named.

## [0.17.0] - 2026-12-08

### Changed
- `gojo clone <url>` now clones into the **gojo home** by default
  (`<gojo home>/<repo-name>`, `~/gojo/<repo-name>`), wherever you run it. It
  used to clone into the current directory. Pass a second argument to choose
  the place: `gojo clone <url> ~/gojo1`; `gojo clone <url> .` keeps the old
  behaviour for an empty current directory. After cloning, gojo reports the
  environment it detected at the clone's path.
- The gojo home is a setting: `defaultGojoHome` in `~/.gojo/settings.json`.
  `gojo setup` records `~/gojo` there once; change it with `gojo settings set
  defaultGojoHome <dir>`. `gojo new` and the user task folder follow it too.
  `GOJO_WORKSPACE_HOME` still overrides it for one shell.

### Deprecated
- `gojo clone --home`: it is the default now, so the flag only warns.

## [0.16.1] - 2026-12-08

### Removed
- A `GOJO_WORKSPACE` line in gojo's `.env` is no longer read. It was a pin
  from older installations that nothing wrote any more, and it silently
  decided the workspace outside every workspace. gojo now ignores it and says
  so once (naming the file and the replacements); the workspace comes from
  `--workspace`, the `GOJO_WORKSPACE` environment variable, the workspace you
  stand in, or the registry default (`gojo workspaces use`).

### Deprecated
- `GOJO_PROFILE`. gojo keeps the environment itself: the workspace's
  `domain.json` `profile` (`gojo profile use <name>`), and `defaultProfile`
  in `~/.gojo/settings.json` for new workspaces (`gojo settings set
  defaultProfile <name>`). Until it is removed in a later minor release the
  variable still works, with one warning that names both commands.
- `gojo setup --git-ssh URL` and the `GOJO_GIT_SSH` / `AGENT_WORKSPACE_GIT_SSH`
  settings. Cloning a workspace is `gojo clone <url>`'s job; `gojo setup`
  prepares a workspace that exists. Until they are removed in a later minor
  release the flag and keys still clone, with one warning that names
  `gojo clone`. `gojo setup` no longer writes `GOJO_GIT_SSH` into gojo's `.env`
  (inside the install directory, so it was lost on every upgrade), and with
  no workspace and no URL it now points to `gojo clone <url>` or `gojo new`.

### Fixed
- A flag that takes a value (`--branch`, `--origin`, `--ref`, `--base`,
  `--git-ssh`, `--profile`, `--group`, `--task`, `--scope`, `--from`, `--path`,
  `--wiki`, `--artifacts`, `--message`, `--workspace` and the rest) now fails
  with "<flag> needs a value" when the value is missing or empty. It used to
  become an empty string and run on. `--team`, `--user` and `--env-from` also
  refuse a value that looks like the next flag, as before.
- `gojo new --resume` is listed in the usage of `gojo new --help`, and the
  `gojo task start` example uses the real task id shape (`t-ab12cd`).

## [0.16.0] - 2026-12-07

### Breaking
- `gojo configure` is now `gojo setup`, and the `configure` and `boot`
  spellings are gone. Flags, behavior and exit codes are unchanged; update
  scripts, workspaces and docs that call `gojo configure` or `gojo boot`.
  The command module moved to `src/commands/setup.mjs`.

## [0.15.2] - 2026-12-07

### Internal
- The split of `gojo.mjs` into modules is complete: the entry file is now
  only parsing, dispatch and the bare-workspace summary (~230 lines), and
  every command loads from `src/commands/<name>.mjs` on use. No command,
  option, message or exit code changed.
  - `src/domain/`: domain files, profiles, schema, loading, lock building,
    repository checks, workspace Git and workspace registration;
  - `src/services/`: trust gate, adoption, assets, status, init, sync,
    setup and the wiki/artifacts outputs;
  - `src/mcp/`, `src/plugins/`, `src/hooks/`, `src/host/`, `src/ssh/`,
    `src/tasks/`, `src/worktrees/` and `src/herdr/` for their features.
- Startup cost fell rather than rose: `gojo --version` is ~72 ms against
  ~78 ms at 0.15.1, because a short-lived invocation no longer resolves the
  whole module graph.
- `tools/move-decls.mjs` now tracks strings, template literals and comments
  when finding declaration boundaries, and `tools/check-names.sh` fails on
  TypeScript syntax errors (which previously silenced its semantic checks).

## [0.15.1] - 2026-12-07

### Added
- `gojo configure` creates an SSH key (`~/.ssh/id_<type>`) and prints its
  public key to register when the selected profile declares a key policy and
  the machine has none. Profiles declare it with `"ssh": {"keyType", "bits"}`
  in `gojo.json`; profiles without a policy never get a key generated, and an
  existing key is never overwritten.
- `gojo boot` runs `gojo configure` (an alias).

### Fixed
- `gojo doctor` no longer crashes with a ReferenceError when the lock has a
  package still pending plugin resolution; it warns as intended.

### Internal
- The CLI is being split out of the single `gojo.mjs` file. No command,
  option, message or exit code changed. The first pass covers:
  - per-invocation state and output (`src/cli/output.mjs`);
  - configuration, files, the credential store, settings, workspace
    resolution, paths and Git (`src/core/`);
  - the command registry (`src/commands/registry.mjs`), which now also holds
    each command's argument rules and drives dispatch.
- `tools/check-names.sh` (uses `tsc`, read-only) reports names that are used
  but never defined or imported. `tools/move-decls.mjs` moves declarations
  between modules.

## [0.15.0] - 2026-12-07

### Added
- **Deprecation policy** (README): a command, flag or config key is
  deprecated for at least one minor release before removal, keeps working
  meanwhile with one stderr warning naming its replacement, and is listed
  under Deprecated and later Removed here. Experimental commands are exempt.
  The `gojo init <url>` warning now says when it was deprecated and that
  removal comes in a later minor release.

### Changed
- **The PreToolUse hook fails closed on its own errors.** An exception in the
  guard now denies Edit, Write, MultiEdit, NotebookEdit and Bash (the reason
  names the log and `gojo doctor`) instead of silently allowing them; other
  tools, unreadable hook input, `SessionStart` and `Stop` still never block.
  Every hook error is appended to `hook-errors.log` in the state directory
  (event, tool and message only, last 200 lines), and `gojo doctor` warns when
  it has entries from the last 7 days.
- **`GOJO_GIT_SSH`** is the config key for the workspace repository URL
  `gojo configure` clones (the `--git-ssh` default). The legacy
  `AGENT_WORKSPACE_GIT_SSH` is still read when it is unset; configure now
  records the URL under the new name.

### Deprecated
- The `experimental` block in `domain.json`. It never switched anything off
  and gojo will not grow feature switches: the `experimental: true` flag in the
  help registry, shown as the Experimental group of `gojo --help`, is the one
  record of what may change. The block is still accepted, prints one warning,
  and is otherwise ignored.

### Removed
- `src/index-journal.mjs`, a module nothing imported.
- `src/experimental.mjs` (the unused feature-switch resolver) and its
  `experimental` test suite. The suite's CI workflow checks (no retried or
  masked test runs, release gate first) moved to a new `ci-workflows` suite.

## [0.14.0] - 2026-12-07

### Changed
- **Help is rebuilt around a command registry** (`src/cli-help.mjs`). Every
  command has one entry: group, a one-line summary, usage, details, examples,
  aliases and whether it is experimental or internal, and every help screen is
  rendered from it.
  - `gojo --help` is now a 43-line overview in six groups (Get started, Daily
    work, MCP servers, Agents, Workspace and machine, Experimental).
  - `gojo <command> --help` prints usage, details and examples;
    `gojo <command> <subcommand> --help` narrows them to that subcommand.
  - New `gojo help [command]` and `gojo help --all`; the latter prints every
    command, the internal ones and the environment variables.
  - Bare `gojo` inside a workspace prints three lines (workspace, branch,
    repositories) and the two everyday groups; outside one, the overview.
  - `docs/cli.md` is generated from the registry (`node tools/cli-docs.mjs`),
    and a test fails when it is stale.
  - Internal commands and aliases (`hook`, `worktree guard`,
    `worktree context-path`, `mcp import`, `orca`, `init <url>`, `repos`,
    `workspace`, `setup`, `tasks`) keep working and show only in
    `gojo help --all`. No command was renamed or removed.
  - Every help screen fits in 80 columns.
- `gojo run --help` prints help instead of trying to run `--help`.

## [0.13.1] - 2026-12-07

### Changed
- `gojo hook` and `gojo worktree guard` no longer appear in `--help`: they are
  internal handlers that Claude Code hooks call, not user commands. Both still
  work; `gojo hook --help` keeps its usage line because `gojo doctor` probes it
  to check that an installed hook can run.

## [0.13.0] - 2026-12-07

### Changed
- **`gojo init` now turns the current directory into a workspace.** It writes
  `domain.json` with the environment it finds (`--profile NAME`, else
  `.gojo/profile`, else the single `.gojo/profiles/<name>`, else your default,
  else `base`), registers the directory and runs the first sync. A directory
  with a `domain.json` is registered as it is. Existing Git checkouts are
  listed, and declared only with `--repos`. It refuses your home directory and
  any place inside another workspace. `gojo init --scaffold` is now the same as
  `gojo init`.

### Deprecated
- **`gojo init <url>`.** It still clones, with a warning; use
  `gojo clone <url>`. Planned for removal in a later release.

### Added
- `gojo clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]`
  clones a team workspace into `./<repo-name>` of the current directory (or
  `dir`, or the gojo directory with `--home`), registers it and runs the first
  sync. It refuses a non-empty destination, a destination inside another
  workspace, and a folder name already registered for another path, all before
  cloning. Workspaces may live anywhere; `~/gojo` is only the default parent.

## [0.12.0] - 2026-12-06

### Action required
- **Shared workspaces now need your trust once per machine.** Before gojo runs
  anything a workspace brings (environment checks, APM and marketplace
  installs, Git plugins, hooks and Claude assets, MCP routes and bundles) it
  shows the list and asks `Trust this workspace and run these? [y/N]`. In
  scripts and CI there is no prompt: run `gojo trust` (after
  `gojo trust --show`) or pass `--trust` to `new`, `init`, `sync` or
  `configure`. `-y` does not imply trust. Workspaces already registered on the
  machine are trusted as they are on the first run after the upgrade.
- **`repo update` only moves the declared ref.** A clone checked out on another
  branch is now skipped (exit 1) instead of being fast-forwarded.
- **Hooks are rewritten** to an absolute `node .../gojo.mjs hook` command when
  `gojo` on PATH is a different installation. Run `gojo sync` or
  `gojo hooks install` once; `gojo doctor` FAILs on a hook that cannot run.
- **Bare `gojo init` is a usage error.** Inside a workspace use `gojo sync`; to
  re-run init, give the repository: `gojo init <url>`.

### Added
- Trust gate (`src/trust.mjs`): gojo fingerprints everything shared content
  would run, without running it, and keeps a per-machine record in
  `$GOJO_STATE_DIR/trust.json` (mode 0600). `gojo trust [--show|--revoke]
  [--json] [--workspace DIR]` reviews, records or revokes it. Non-TTY and
  `--json` runs fail closed with `<workspace> is not trusted: review with gojo
  trust --show, then run gojo trust (or pass --trust)`. `gojo new` records the
  environment you chose; `gojo init <url>` always asks.
- `gojo add-mcp` requires a trusted workspace, then records the route you
  named, so `VAR=... gojo add-mcp <name> --no-start` works without a prompt.
- One runtime version: the CLI reads its version from the `package.json` it
  ships with. A hand-made copy of only `gojo.mjs` also needs the adjacent
  `package.json` and `src/`.
- A release gate: `tests/release-version.test.sh` compares the CLI version,
  `package.json`, the newest CHANGELOG heading and the packed npm tree. The
  publish workflow runs it before anything is published, tagged or released.
- `docs/onboarding.md`: a newcomer's path from install to a working workspace.

### Changed
- `repo update` / `repos update` fast-forward only the declared ref. Detached
  clones move only when their commit is an ancestor of the new tip; dirty
  clones are skipped; Git runs non-interactively with a 120-second limit. Every
  skip or error exits 1 with a reason per repository, and `--json` prints one
  array of `{path, status, reason, from, to}`. It never writes the lock.
- Hooks can no longer fail open: the hook command is `gojo hook` only when
  `gojo` on PATH is this installation, older entries upgrade in place, and the
  hook reads its input as a stream (a pipe `EAGAIN` used to turn the input into
  `{}` and allow the action). `gojo doctor` runs the installed hook and FAILs
  when it cannot, and warns when main clones exist without user-scope hooks.
- The Bash hook now reads the command line and also denies obvious writes into
  main clones: `>`, `>>`, `tee`, `sed -i`, `cp`, `mv`, `rm`, `touch`, `mkdir`.
- `gojo publish --json` prints exactly one JSON document: the dry-run plan, a
  blocked plan with `ok: false`, the apply/push report, or one masked
  `ok: false` result for any failure after the plan, including a push that
  fails after a local commit (`committed`/`commit` show the real state).
- `gojo new` creates the workspace's Git repository and selects branches
  before plugin and MCP work; a mandatory-plugin failure is a warning that
  names `--no-plugins`.
- `configure` and `sync` initialize only missing submodules and never move an
  existing clone. A submodule folder that already holds local files is left
  for adoption with a warning instead of failing the sync.
- `mcp bundle sync` tries every declared source and exits 1 at the end with one
  `fatal:` line per failed source.
- The ADO host-key check is a WARN unless a needed route depends on it; without
  APM the lock is written with plugin entries marked pending.
- Declaring an identical repository again is a no-op (`already declared`).
- Missing option values (`--team`, `--user`, `--env-from`) are usage errors,
  and `--env-from` is validated before the target directory is created.
- `gojo mcp status` names a Node older than 20, which some stdio servers need.
- The publish workflow no longer retries a failed test run.
- `tests/run.sh` runs suites in parallel (`GOJO_TEST_JOBS`, default: CPU
  count) and prints per-suite timings; a full run drops from about 9 minutes
  to about 2.5. `GOJO_TEST_JOBS=1` runs them one at a time.

### Fixed
- `configure` no longer aborts on a `domain.json` without `schemaVersion`: the
  user-scope hooks hint is advisory and can no longer end the command.
- `gojo doctor` reads the artifacts gitlink from `HEAD`, so it stays quiet once
  sync has recorded it.
- Linux install docs: npm with a per-user prefix (never `sudo`), the source
  clone in `~/src/gojo` rather than the workspace home, Node 20 from
  NodeSource or nvm, and the Homebrew tap's lag on Linux.

### Not in this release
Designed and partly written, but not wired in or tested: `gojo new --resume`,
`--strict` / `GOJO_STRICT`, `gojo doctor --offline`, quiet empty local
artifacts/tasks stores, selected-route-only package status in `mcp status`,
and enforcement of the `experimental` feature switches (the schema accepts
the block; every feature stays enabled).

## [0.11.0] - 2026-12-06

### Added (agent support)
- Scoped skills: `gojo-workspace`, `gojo-task-start`, `gojo-cross-repo-change`,
  `gojo-task-finish`, `gojo-repo-onboard`, `gojo-mcp`, `gojo-doctor`,
  `gojo-outputs` and `gojo-publish`. `gojo skills install --scope
  workspace|directory|user`: workspace skills install into one workspace,
  `~/gojo`, or (for sessions that start inside a clone or worktree, where
  Claude Code cannot see workspace skills) the Claude config home; they gate
  themselves on `gojo status --json`, so a user-level copy stays inert outside
  a workspace. `gojo-setup` keeps the home-directory install.
- `gojo status [--json]`, `--json` on `doctor`, `mcps` and `repo list`.
- `gojo agents-md [--check]` and a managed `CLAUDE.md`/`AGENTS.md` section
  written by `gojo sync` (`--no-agents` skips); optional `description` on a
  declared repository feeds its Purpose column.
- Claude Code hooks (`gojo hook`, `gojo hooks install|uninstall|status`):
  SessionStart context, a PreToolUse guard for main clones and credentials, and
  a Stop reminder to update task notes; installed by `sync` into
  `.claude/settings.local.json`.
- `gojo worktree remove` and `worktree prune [--merged] [--apply]`,
  `gojo repo update` (fast-forward only), `gojo foreach`.
- `gojo task start --repo ... --worktrees` (one worktree per repository on one
  branch), `task status`, `task note`, `task done --cleanup`; tasks record an
  optional `branch`.

### Fixed
- `gojo worktree whoami` reported `managed: false` (and `worktree list` "not
  created by gojo") for gojo-made worktrees when the workspace path went through
  a symlink, such as `/var` on macOS.

## [0.10.0] - 2026-12-06

_Never published on its own: these changes shipped as part of 0.11.0._

### Added
- Local-to-shared adoption: `gojo wiki set`, `gojo artifacts set` and
  `gojo task repo set` on a folder that already has files no longer fail at
  sync. `set` probes the remote first (unreachable, empty, or a missing
  `--ref` fails before `domain.json` changes) and warns what sync will do;
  `gojo sync` clones beside the folder, copies the local files into the clone
  as uncommitted changes (a file already on the remote wins; a differing local
  file is kept as `<name>.local`), verifies the copy, and swaps the folder in
  atomically. The original folder is kept as `.<name>.gojo-prev-*`;
  `gojo doctor` warns until it is removed. `--frozen` does not adopt.
- `gojo new --default`: explicitly make a new workspace the registry default.
- Per-command `--help` (`task`, `repo`, `worktree`, `wiki`, `artifacts`,
  `workspaces`, `sync`, `doctor`, `publish`, ...); `gojo skills list` now
  reports where each bundled skill is installed (workspace `.claude/skills`,
  workspace source `.gojo/skills`, Claude config home).
- The `==> workspace: <name> (<why>)` line on stderr when the effective
  workspace is not the registry default or the current directory is inside
  another one; stdout stays parseable for `--json`/`--shell`.
- `gojo doctor` warns once about declared bundle sources that have never
  synced (`run gojo mcp bundle sync`), without using the network; the warning
  also appears for users who deliberately run `--no-mcp`, which never fetches
  them.

### Changed
- Workspace resolution: the `--workspace` flag, then `GOJO_WORKSPACE` from
  the process environment, then the workspace containing the current
  directory (registered workspaces, and directories with a `domain.json`),
  then a `GOJO_WORKSPACE` persisted in gojo's `.env` (an older-install
  leftover that nothing in gojo writes; it applies only outside any workspace
  and is warned about when a workspace you stand in wins over it — silently
  for the `worktree guard` hook), then the registry default, then
  `~/gojo/gojo`. Commands run inside a workspace now operate on that
  workspace. Mutating commands refuse a directory that matched only through
  an unregistered `domain.json` (`gojo workspaces add` or `--workspace`
  required); reporting commands work and say `unregistered`. A stale `.env`
  pin no longer bypasses that gate: standing in an unregistered checkout with
  one now hits the unregistered gate.
- Commands reject unknown or stray positional arguments before any side
  effect (`error: unexpected argument ...`; `gojo mcp clients status` points
  at `gojo mcp status`). Scripts that relied on extra arguments being
  silently ignored now fail with exit 1.
- `--no-mcp` skips Git bundle sources entirely: no clone, fetch or SSH probe
  of bundle hosts (retry later with `gojo mcp bundle sync`). Without the
  flag, `gojo new` and `gojo configure` fetch bundle sources softly —
  non-interactive (no password or host-key prompts), bounded to two minutes
  per Git call — and an unreachable source only prints a `warning:`; the
  command still finishes with exit 0. `gojo mcp bundle sync` stays loud and
  exits 1 on failure.
- Profile `plugins.json` `marketplace`: the ref may be declared as
  `marketplace.ref` or as a `#ref` suffix on `marketplace.repo` (a declared
  `ref` wins). gojo passes the ref to `apm` exactly once — `apm marketplace
  add` refuses a `repo#ref` value combined with `--ref`.

### Fixed
- Origin checks read the stored Git configuration
  (`git config --local --get remote.origin.url` and `--get-all
  remote.origin.pushurl`) instead of `git remote get-url`, so global or
  system `insteadOf`/`pushInsteadOf` rewrites no longer cause false blocking
  errors: cached bundle source clones (`cached bundle source origin does not
  match`), `gojo publish` origin/push-URL checks, and worktree ownership
  markers, which now record the declared URL instead of a rewritten one.
- `gojo new` no longer switches the registry default silently. A new
  workspace becomes the default only when it is the first one, when the
  recorded default's `domain.json` no longer exists, or with `--default`;
  otherwise it prints `default stays <name>` and still registers it.
- `gojo repo add` declares the repository only: it no longer clones and no
  longer registers a submodule; `gojo sync --update-lock` clones, registers
  and locks it (a `file://` add no longer prints a git `fatal`).
- `gojo sync` unregisters the gitlink of a repository that was previously
  locked and is no longer declared (`.gitmodules` section, gitlink and lock
  entry dropped in one local commit limited to those paths; other staged
  files untouched; the clone is never deleted). `gojo repo remove` lists the
  leftovers — clone, submodule registration, `.git/modules/<name>` Git data,
  linked task worktrees — with the command that removes each. `gojo doctor`
  warns about remaining undeclared gitlinks, including hand-added submodules,
  and `gojo worktree list` marks undeclared groups `(undeclared)`.
- `gojo task share` refuses dropped tasks, gives the shared copy a fresh id
  (the original `mine` task keeps working and is marked `(shared as <id>)`
  in `task list`/`task show`), and warns when the task's parent is not in
  the workspace tier.
- Expected failures print `error: <message>` with no stack trace; unexpected
  ones print `internal error: ...; rerun with GOJO_DEBUG=1 for the stack`.
  Output piped into a closed reader (for example `| head -1`) exits 0 quietly.

## [0.9.0] - 2026-12-05

### Added
- `gojo task`: tasks with the states `in-discovery`, `initialized`, `working`,
  `completed`, plus `blocked` and `dropped`, enforced transitions and parent/child
  completion rules. Four tiers: `user` (`~/gojo/tasks`), `mine` (workspace user
  branch only), `workspace` (team branch) and `repo` (a dedicated tasks
  repository, `tasks/<group>/<repo>/<id>.md`). Commands: `add`, `list`
  (`--all`, `--scope`, `--repo`, `--state`, `--tree`, `--json`), `show`, `init`,
  `start`, `block`, `unblock`, `done`, `drop`, `move`, `share`, `save`, `land`
  and `repo`.
- `tasks` in `domain.json`: the tasks repository, mounted as a submodule of the
  workspace like `artifacts`, worked on from a branch named after the user.
  `gojo publish` records the team branch tip and never stages `mine` tasks on
  the team branch; `gojo doctor` warns when they are tracked there.
- Wiki and artifacts repositories are worktree-capable: `gojo worktree create
  artifacts artifacts <task>` (or the shorthand `gojo worktree create artifacts
  <task>`) creates `.worktrees/artifacts/artifacts/<task>` from the artifacts
  submodule, `wiki` works the same way, and both are exempt from the worktree
  policy's repository-group list. `worktree path`, `context-path`, `guard`,
  `list` and `whoami` cover them, and herdr treats them as declared
  repositories. Agent identity also resolves for repositories whose Git data
  was absorbed into the workspace's `.git/modules` (every repository added
  with `repo add`), by reading `core.worktree` when `git worktree list` names
  the Git directory instead of the working tree.

### Changed
- `gojo repo add` falls back to `main` when the remote has neither `develop` nor
  `master`; it asks (or fails without a terminal) only when none of the three
  exists.
- Declared repositories are workspace submodules by default. `gojo sync` and
  `gojo repo add` register each cloned repository (and the wiki repository)
  as a submodule of the workspace: `.gitmodules` plus a gitlink, committed
  locally in one commit that holds only those paths. Nothing is pushed, a
  path already tracked as normal files is refused, and `--frozen` registers
  nothing. Inventory-only (`repositories.submodules: false`) is unchanged.
- Nested submodules are no longer supported: clones are not recursive, locks
  no longer record per-repository `submodules`, and gojo never runs
  `git submodule ... --recursive`.

### Removed
- `gojo repo add --submodules` / `--no-submodules` and the per-repository
  `submodules` field in `domain.json`. A leftover field is ignored; `sync` and
  `doctor` warn about it.

## [0.8.1] - 2026-12-05

### Added
- `gojo repo add <url>` derives the workspace path from the remote URL: an
  Azure DevOps SSH URL `git@ssh.dev.azure.com:v3/<org>/<project>/<repo>` lands
  in `repos/<project>/<repo>` (the organization prefix is ignored), the
  `ssh://` and `https://dev.azure.com/<org>/<project>/_git/<repo>` forms behave
  the same, and other hosts use `repos/<owner>/<repo>`. `--group` and `--path`
  still win.
- `gojo repo add` and `gojo wiki set` pick the branch themselves: `develop`
  when the remote has it, else `master`, else `wiki` for the wiki; only when
  none exists do they ask, and in a non-interactive shell they tell you to pass
  `--ref`. An explicit `--ref` skips the remote check.

### Changed
- An Azure DevOps URL whose project name is not a plain path segment (for
  example `My%20Project`) is refused with a request for `--path`, instead of
  falling back to the team directory.

## [0.8.0] - 2026-12-05

### Added
- `wiki` in `domain.json`: Markdown-only documentation for humans, either a
  folder tracked by the workspace repository or its own repository (`wiki.repo`,
  cloned and locked like a declared repository). `gojo sync` and `gojo doctor`
  warn about non-Markdown files.
- `artifacts` in `domain.json`: HTML and Markdown outputs shared through a Git
  submodule of the workspace (`artifacts.repo`). Cloned on its branch, not
  locked; `gojo sync` registers the submodule (`.gitmodules` + gitlink, local
  commit) so a plain `git add` never embeds the folder; `gojo publish` records
  the current commit as the gitlink. Without a
  repository the folder is local, ignored, and every `sync` and `doctor`
  warns that it may be lost.
- Agent identity: worktree ownership markers record `<repo>/<task>`, group,
  repository, task and a credential-free remote; `gojo worktree list` groups
  worktrees by repository (with `--json`), and `gojo worktree whoami`
  (`--json`, `--shell`) names the current directory.
- `gojo shell-init zsh|bash`: opt-in `claude` shell function that exports
  `GOJO_AGENT*`, warns in read-only main clones, and consults herdr only when
  `GOJO_HERDR=1`; `GOJO_NO_WRAP=1` bypasses it.
- `gojo repo add|list|remove`: declare or drop a repository in `domain.json`
  with the same URL, path and ref validation sync applies. `add` derives
  `repos/<project>/<repo>` from an Azure DevOps URL (organization ignored;
  `owner/repo` on other hosts) and picks `develop`, else `master`, asking only
  when neither exists. `gojo wiki set` looks for a `wiki` branch.
- `gojo wiki` and `gojo artifacts` (`show`, `set <url> [--ref]`, `unset`);
  `gojo new` takes `--wiki URL` and `--artifacts URL` and asks for both
  interactively.


### Changed
- A single `repositories.wiki` entry is read as the top-level `wiki`; declaring
  both, or more than one, is an error.

## 0.7.0

### Added
- Per-machine MCP connector selection: `domain.local.json` may override
  `mcp.servers` with a local subset that fully replaces the shared list for
  that machine, and `gojo mcp use` selects it interactively (`--all`,
  `--none`, `--reset`), with `gojo add-mcp` suggestions for missing
  credentials. Narrowing does not remove previously registered client
  entries. Interactive `gojo init` on a workspace that declares MCP routes
  asks which connectors to enable (default all) before the first sync;
  non-interactive flows keep the shared selection, and `gojo new` never
  prompts (its scaffold declares no routes).
- `gojo init <workspace-git-url>` adopts the published common branch from
  `origin/<teamName>` when the local branch is missing, so consumers set up a
  published workspace from the git link alone. It also accepts `--branch NAME`
  (validated) for workspaces whose remote default branch is not the team
  branch, and no longer pre-checks out gitlinks: inventory-only superprojects
  (`repositories.submodules: false`) clone without submodule worktrees, while
  submodule-mode domains still initialize them after reading `domain.json`.
- `gojo publish`: publish a hand-built or `gojo new` workspace as a Git
  superproject, with declared repositories as gitlinks pinned to
  `domain.lock.json` and `.gitmodules` URLs from the declared repo URLs.
  Dry run by default; `--apply` and `--push` are opt-in. Options:
  `--origin`, `--branch` (remote target only; never switches branches),
  `--force-origin`, `--skip-uncloned`, `--resolve-remote`, `--json`.
  Newly staged changes come from an allowlisted file set; pre-existing tracked
  files remain in the published tree and are secret-scanned. Secret content,
  credential-bearing URLs, symlinks and files over 10 MiB block the run with
  masked output.
  Pushes are `HEAD:refs/heads/<target>` with no force, tags, upstream or
  submodule recursion. Consumers `git clone -b <branch> <url>` (or
  `gojo init <url> --branch <branch>`), then `gojo sync --frozen` and
  `gojo doctor`.
- `gojo herdr install|sync|open` and `gojo worktree create --herdr`: one herdr
  space per declared repository and one tab per Gojo-owned task worktree.
  Object mapping lives under `$GOJO_STATE_DIR/herdr`; gojo reuses only the
  herdr objects it created, reports `needs-attention` without changes
  (`--recreate` to replace), never installs or starts herdr implicitly, and
  never runs commands in panes. With no `HERDR_*` variables the default
  session is used; a stale named session or socket is a hard error.
- `gojo worktree create --locked-base`: opt-in fallback to the repository's
  locked commit when no policy remote base is usable. Precedence:
  `--base` > policy remote base > `--locked-base`.
- Example domain in `domains/example`.
- GitHub Actions test workflow: full shell suites on Ubuntu and macOS
  (Node 20, Python 3.12), plus module syntax checks. The Windows shim is not
  covered by the bash suite (Git Bash/MSYS is unsupported).

### Changed
- `gojo configure` no longer probes or prompts for Orca or herdr. Install them
  explicitly with `gojo orca install` / `gojo herdr install`.
- `domain.lock.json` now uses `lockFormat: 2`: it records `engine.version`
  instead of pinning the gojo engine's content hash. Running a different gojo
  version only warns; `sync --frozen` stays strict on all content hashes.
  Format-1 locks remain readable and are upgraded by `sync --update-lock`.
- `domain.json` is validated against `domain.schema.json`; unknown properties
  are rejected. Remove undeclared keys (such as a legacy `name`) when
  upgrading.
- README now leads with the problem it solves.

### Fixed
- Lock hashes now cover only what a clone contains: git-ignored machine-local
  files (`__pycache__`, local settings) no longer make `sync --frozen` fail on
  a fresh clone.

### Security
- MCP gateway: loopback `Host`/`Origin` checks, 4 MiB request-body limit,
  route-scoped sessions, shutdown Bearer token from `<state>/gateway/token`,
  optional client Bearer auth (`GOJO_MCP_REQUIRE_TOKEN=1`, off by default),
  `--routes` and `--no-env-file` engine flags, allowlisted child environment,
  prewarm off by default, per-route disable on a bad bundle, pinned
  `mcp-remote`, redacted mode-0600 rotating logs, and a JSON pidfile that
  cannot kill a recycled or foreign process.
- MCP bundle sources: only `https`, `ssh`/scp-like and local `file` repositories
  (with a trusted-input warning); credential URLs, remote-helper transports and
  option-like values are rejected. Unpinned, corrupt or hash-mismatched bundles
  fail loudly instead of being served.
- `gojo publish` never writes generated files through symlinks, scans tracked
  content (including index blobs) for secrets, and masks credentials in plans
  and reports.
- Shared-file read-modify-write (`install/.env`, `domain.json`,
  `domain.lock.json`, `mcp-catalog.json`, plus the secrets and settings
  stores) is cross-process locked with dead-owner reclaim and timeout, so
  concurrent gojo writers no longer lose updates or corrupt these files.
  Domain-lock writes revalidate the domain and previous lock under the lock
  and fail with a rerun instruction on a mid-sync change.

## 0.6.0

### Added
- Workspace MCP sync to Claude Code, Claude Desktop and Cursor (`gojo mcp clients`).
- `username` in machine settings; `--user` and an interactive prompt.
- `docs/mcp-clients.md`; `docs/runbook.md` replaces the root runbook.

## 0.5.0 and earlier

See the git history.
