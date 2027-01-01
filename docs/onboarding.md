# Getting started with gojo

This page covers the stable core only (commands that change only under the
[deprecation policy](deprecations.md)): enough to join a
workspace, change code in several repositories and ship it. Everything else is in the
[reference](reference/index.md) and the [runbook](runbook.md).

The whole loop is three commands: `gojo start`, `gojo status`, `gojo finish`.

## 1. Install

macOS:

```bash
brew install gouravb20/tap/gojo
```

Linux (Node 20+; the npm package is the recommended install). Use a per-user
prefix and never `sudo`:

```bash
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
npm install -g @gouravb20/gojo
```

Check with `gojo --version`. Use one install method only; `command -v gojo`
shows which executable you run.

## 2. Join a workspace: one command

```bash
gojo clone <workspace-repo-url>
```

That is the whole setup. `gojo clone`:

1. asks the team name (Enter keeps the repository name), checks your SSH key and
   fetches only the team branch into `~/gojo/<organization>/<team>`, where the
   organization comes from the workspace's environment
   ([layout](reference/layout.md));
2. shows a short summary of what the workspace will run on your machine (tools,
   checks, MCP servers, hooks, test commands) and asks `Continue? [Y/n]` — Enter
   accepts; `--review` shows every command and defaults to no;
3. continues into `gojo setup` in the same process, with at most one question:
   `install N missing tools (...) and the gojo Claude Code plugin? [Y/n]`;
4. ends with the line that starts your first task:
   `ready: cd ~/gojo/<organization>/<team> && gojo start <work-item> --repos <group/repo,...>`.

If a step cannot finish, the last line says `setup reported problems` instead of
`ready:`; run `gojo doctor` in the workspace, it names the command that fixes each
problem. `gojo clone --no-setup` stops after the clone (then `gojo setup` and
`gojo doctor` do the rest).

For scripts and CI nothing asks: `GOJO_TRUST=1` (or `--trust`) accepts the
summary, `--install-tools` and `--install-plugin` accept the install question,
and `-y` alone never installs anything. Without a terminal and without
`GOJO_TRUST=1` the clone stops before anything runs.

An accepted workspace is put in **source trust mode**: when the team merges a
change to its branch (a new tool, a changed test command), the next sync accepts
it without a prompt and prints one `workspace update: ...` line, because the
files are byte-identical to what the team reviewed. Anything that did not come
through the team branch (an uncommitted edit adding a tool or an MCP route, a
different origin) still asks. `gojo trust --show` names the mode;
`gojo trust --mode strict` makes gojo ask for every change.

Other ways to start: `gojo new my-work` (a fresh workspace) or `gojo init` (make
the current directory one).

## 3. Stay current without thinking about it

In a workspace with a team, the read-only main clones under `repos/` follow
`origin` by themselves: `gojo start` and `gojo sync` fast-forward them,
a Claude session start refreshes them in the background (every 30 minutes at
most), and `gojo autoupdate on` schedules it with launchd or systemd even when
nothing is open. A clone with local changes or a diverged history is skipped
and reported, never touched. `gojo status` shows when they were last current,
`gojo repo update` forces a refresh, and `gojo doctor` warns when the refresh
keeps failing (usually an SSH key that is not loaded). See
[reference/follow.md](reference/follow.md).

## 4. Daily loop

```bash
gojo status                        # where am I, what is open, is anything stale
gojo start ADO-1234 --repos shop/api,shop/web -m "Add coupons"
                                   # one worktree per repository, one shared branch
# edit, test and commit in the worktrees gojo printed; never in repos/
gojo finish ADO-1234               # dry run: what would be pushed, tests, PRs
gojo finish ADO-1234 --apply       # push and open one linked PR per repository, in merge order
gojo finish ADO-1234 --cleanup     # after the merge: remove the finished worktrees
```

- The work item is `ADO-1234` or `AB#1234` (Azure Boards), `owner/repo#12` or
  `#12` (a GitHub issue), or any name you like. `-m TEXT` (or `--title TEXT`)
  names the task; without it, gojo reads the work item's own title with `az` or
  `gh` when they are installed and signed in.
- `--repos` takes `group/repo` names in merge order; `gojo repo list` shows what
  the workspace declares.
- `gojo finish` without `--apply` changes nothing. `--apply` runs each declared
  test command first and pushes only what you committed.
- Pull requests on Azure DevOps need the `azure-devops` extension of `az`;
  `gojo doctor` warns when it is missing and `gojo setup --install-tools`
  installs it.

### Docs about a repository

```bash
gojo docs shop/api                 # Claude opens in the read-only code, with a docs folder attached
gojo docs finish shop/api          # dry run: which files would be sent
gojo docs finish shop/api --apply  # one pull request against the workspace repository
gojo docs finish shop/api --cleanup
```

The docs land in `context/repos/shop/api/` of the workspace, so the whole team
and every agent reads the same ones. The pull request goes to the team branch,
the branch with the team's name, which must be on the workspace repository's
`origin`. See [docs sessions](reference/docs.md).

Reports and generated pages go to `artifacts/`. When the organization shares its
artifacts, `gojo artifacts publish` sends yours to the team; see
[artifacts](reference/artifacts.md).

## 5. Connect the MCP servers

```bash
gojo mcp clients                   # register MCPs in Claude Code, Cursor, Claude Desktop and Codex
gojo mcp up                        # start the local gateway
gojo add-mcp <name>                # a needed MCP that is missing credentials
```

Credentials are stored on your machine only, in `~/.gojo.json` (mode 0600).
Type them when asked. `gojo env` lists their names, never the values. They are
never written to the workspace or a repository, so never paste a token into a
file, a script or a chat. For scripts, `VAR=... gojo add-mcp <name> --no-start`
reads the value from the environment.

## 6. Three safety rules

1. **Never edit a main clone.** `repos/<group>/<repo>` is read-only. All work
   happens in the worktrees `gojo start` creates.
2. **No recursive submodule updates.** Never run `git submodule update
   --recursive` or `git pull --recurse-submodules` in the workspace. Use
   `gojo sync` and `gojo repo update`.
3. **Ask before you push.** gojo never pushes on its own. These commands push,
   and only when you run them: `gojo finish --apply`, `gojo docs finish --apply`,
   `gojo artifacts publish` and `gojo publish --push`. gojo's skills tell an agent
   to ask you first. With gojo's hooks, Claude Code also asks you before
   `gojo artifacts publish`; for the others its own permission settings decide
   whether an agent can run them without a prompt.

## 7. Maintainers: declare repositories

Whoever maintains the workspace declares a repository, then clones and locks it:

```bash
gojo repo add <git-url> [--ref BRANCH]
gojo sync --update-lock            # clones, registers and locks it
gojo repo list
```

Teammates run `gojo sync` after pulling the workspace (`--frozen` in CI): it
enforces what the maintainer locked. Pin a repository to its locked commit with
`"pinned": true`, or the whole workspace with `repositories.follow: "lock"`.

## Where to go next

- Everything else: the [reference](reference/index.md) and the [runbook](runbook.md).
- The older per-repository worktree commands (`gojo worktree --help`) still
  work and are documented in the [reference](reference/index.md).
- MCP client details: [mcp-clients.md](mcp-clients.md).
- Stuck: run `gojo doctor`, then ask the workspace maintainer with its output.
