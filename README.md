# gojo — the multi-repo workspace for coding agents

**Pin every repo, give each agent its own safe worktree, and reproduce the
whole setup with one command.**

Gojo makes an agent workspace declarative: a team describes its repositories,
docs, skills, hooks and MCP servers once in `domain.json`, commits it with a
lock file, and every member converges to the same setup. Agents (Claude Code,
Cursor, Claude Desktop, Codex) work in per-task worktrees; the repositories
under `repos/` stay read-only.

This distribution is CLI-only: no container images and no downloaded tool
artifacts. MCP servers run as host processes and Docker is not required.

Try it without a team workspace: `gojo new demo && cd ~/gojo/base/demo && gojo doctor`.
[`domains/example`](domains/example) is a small, harmless domain you can copy.

## Member quickstart

You need Node.js 18+ (20+ recommended), Git and Python 3. Everything below is
safe to read before you run it: gojo shows what a workspace would run and asks
first.

### 1. Install

    brew install gouravb20/tap/gojo        # macOS
    npm install -g @gouravb20/gojo         # macOS or Linux

Install it one way only, never with `sudo`, then check `gojo --version`. Linux
prefix problems, `pnpm`, running from a clone and other options are in
[install](docs/reference/install.md).

### 2. Clone the team workspace and decide on trust

    gojo clone <workspace-git-url>

gojo asks for the team name, clones the workspace to
`~/gojo/<organization>/<team>`, registers it, runs the first sync and continues
into `gojo setup`. The organization is the name the team's environment gives:

    ~/gojo/acme/shop/
      context/                 reviewed docs, shared by the team
      repos/shop/api/          main clones, read-only
      .worktrees/              where you and your agents work
      artifacts/  wiki/        generated pages, and Markdown for people

The whole tree, and what happens to workspaces you already have, is in
[layout](docs/reference/layout.md). A shared
workspace can make gojo run checks, install declared tools and plugins, install
hooks and start MCP servers on your machine, so before any of that it shows a
short summary and asks:

    Continue? [Y/n]

Enter accepts (`--review` lists every command and defaults to no). Then it asks
at most one more question, `install N missing tools (...) and the gojo Claude
Code plugin? [Y/n]`, and ends with `ready: cd ~/gojo/<organization>/<team>
&& gojo start <work-item> --repos ...`. For scripts: `GOJO_TRUST=1`, `--install-tools`,
`--install-plugin`; `--no-setup` stops after the clone. Your answer is stored on
this machine only; later changes the team merges to its branch are accepted
without asking, while anything else still asks (`gojo trust --mode strict` asks
for everything; read the list first with `gojo trust --show`). `-y` never grants
trust, and without a terminal an untrusted workspace fails closed. Details:
[trust](docs/reference/trust.md).

### 3. Set up the machine

    cd ~/gojo/<organization>/<team>
    gojo setup

`gojo setup` runs the environment's checks, reports missing tools, installs the
plugins the environment requires, prepares SSH access for the declared Git
hosts and registers the workspace's MCP routes in your clients. It does not
install tools or create SSH keys unless you say yes on a terminal or pass
`--install-tools` or `--create-ssh-key`. Every file it can write outside the
workspace is listed in [SECURITY.md](SECURITY.md#writes-outside-the-workspace).
Add `--no-mcp` to skip MCP work.

The guards that stop an agent from editing a read-only clone or reading the
credential store are Claude Code hooks. `gojo sync` installs them for the
workspace; a session started inside a main clone or a task worktree only reads
your user settings, so on a terminal `gojo setup` offers to install them there
too (default yes). Without a terminal, or to do it later:

    gojo hooks install --scope user

If you use the gojo plugin for Claude Code, it already supplies these hooks and
the skills; gojo detects it and skips its own hook install, so you do not end up
with both. See the [plugin reference](docs/reference/plugin.md).

### 4. Start a task

    gojo start ADO-1234 --repos shop/schema,shop/api

This creates one worktree per repository on one shared branch under
`.worktrees/`, records the task locally and prints the merge order and a launch
line. Work only in those worktrees. Never edit a clone under `repos/`.

### 5. Check where you are

    gojo status
    gojo worktree whoami

`gojo status` shows the workspace, whether you are in the workspace root, a
main clone or a task worktree, drift, active tasks and MCP health. Add
`--json` for scripts and agents.

### 6. Finish the task

    gojo finish ADO-1234
    gojo finish ADO-1234 --apply
    gojo finish ADO-1234 --cleanup

The first command is a read-only plan: each worktree's branch, uncommitted
changes, unpushed commits and existing pull requests. `--apply` first runs the
`test` command each repository declares in `domain.json`, in merge order,
before anything is pushed; one failure stops with nothing pushed or recorded,
and a repository without a declared test is reported as "not declared in
domain.json; not run", so run those tests yourself. It then pushes the recorded
branches (never forced), opens one linked pull request per repository and
requests the declared reviewers. It needs `gh` for GitHub or `az` for Azure
DevOps. A task with several repositories gets draft pull requests that are
marked ready once every sibling exists and is linked; `--draft` keeps them
drafts. A rerun resumes and never opens a duplicate. Merge the pull requests in
the printed order, then `--cleanup` removes the merged, clean worktrees, squash
merges included when the provider confirms the merge at the worktree's current
commit. Notes, remote branches and main clones are never touched. Details:
[finishing a task](docs/reference/finish.md).

### 7. Write docs about a repository

    gojo docs shop/api
    gojo docs finish shop/api
    gojo docs finish shop/api --apply

The first command opens Claude in the read-only code of `shop/api`, with a docs
folder of the workspace repository attached. Whatever documents the code, a
person or a skill, writes there; the product repository is not touched.
`finish` shows what would be sent, and `--apply` opens one pull request against
the team branch of the workspace repository. That branch has the team's name and
must be on `origin`. Details: [docs sessions](docs/reference/docs.md).

### 8. When something is wrong

    gojo doctor

`gojo doctor` names the fix for each problem and exits 1 on a failure. Add
`--json` to feed it to an agent, `--offline` to skip the checks that need the
network, and `--strict` (or `GOJO_STRICT=1`, also on `new`, `setup` and `sync`)
to exit 1 on warnings too; see [diagnostics](docs/reference/diagnostics.md). The `/gojo:doctor` skill sorts its output into
what the agent can fix and what needs you; see the
[Claude Code plugin](docs/reference/plugin.md).

`gojo help` lists the commands members use day to day; `gojo help --maintainer`
lists the rest, and `gojo help --all` everything. Maintainers measure a pilot
with `gojo metrics` ([guide](docs/maintainers/pilot-measurement.md)).

## Documentation

| I want to | Read |
|---|---|
| Look up a command or flag | [docs/cli.md](docs/cli.md), or `gojo <command> --help` |
| Learn the daily flow on a team | [docs/onboarding.md](docs/onboarding.md) |
| Operate gojo: install, workspaces, MCP, recovery | [docs/runbook.md](docs/runbook.md) |
| Connect Claude Code, Desktop, Cursor and Codex to MCP | [docs/mcp-clients.md](docs/mcp-clients.md) |
| See workspaces and MCP clients in a browser (`gojo console open`) | [docs/reference/console.md](docs/reference/console.md) |
| Upgrade a team to 0.42 | [docs/upgrade-0.42.md](docs/upgrade-0.42.md) |
| Know what belongs in `context/`, `artifacts/` and `wiki/` | [context](docs/reference/context.md), [artifacts](docs/reference/artifacts.md) |
| Understand the domain file, lock, worktrees, profiles, gateway | [docs/reference/](docs/reference/index.md) |
| See what gojo writes outside the workspace | [SECURITY.md](SECURITY.md) |
| Know what is deprecated and when it goes | [docs/deprecations.md](docs/deprecations.md) |
| See what changed | [CHANGELOG.md](CHANGELOG.md) |

Maintainers: the [release train](docs/maintainers/release-train.md), the
[1.0 criteria](docs/maintainers/one-point-oh.md), the
[second-reviewer policy](docs/maintainers/review-policy.md), the
[pilot measurement guide](docs/maintainers/pilot-measurement.md) and the
[console UI build](docs/maintainers/console-ui.md).

## Deprecation policy

gojo is pre-1.0: until 1.0, a minor release may rename or remove a command,
flag or config key without a deprecation period, and the
[CHANGELOG](CHANGELOG.md) lists it under **Breaking** or **Removed**. From 1.0
on, a command, flag or config key is deprecated for at least one minor release
before it is removed. The legacy `gojo task` command has a planned removal
target of 0.40.0. The full policy and the list of what is deprecated are in
[docs/deprecations.md](docs/deprecations.md).
