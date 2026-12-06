# Getting started with gojo

This page covers the stable core only (commands that change only under the
[deprecation policy](../README.md#deprecation-policy)): enough to join a
workspace, change code in several repositories and ship it. Everything else is in the
[README](../README.md) and the [runbook](runbook.md).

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

## 2. Get a workspace

Join your team's workspace, or start an empty one:

```bash
gojo clone <workspace-repo-url>    # clones the team workspace into ./<name> and runs the first sync
gojo new my-work                   # or: a fresh ~/gojo/my-work
gojo init                          # or: make the current directory a workspace
cd ~/gojo/<name>
gojo doctor                        # must end with no failures
```

`gojo clone` shows what the team workspace would run on your machine (checks,
plugins, hooks, MCP servers) and asks `Trust this workspace and run these?`
before running any of it. Without a terminal it stops instead: review with
`gojo trust --show`, then run `gojo trust`. Trust is recorded per machine and
asked again when the workspace adds something new.

`gojo doctor` is the first thing to run whenever something looks wrong; it
usually names the command that fixes each problem. `gojo sync --frozen` checks
the workspace against its lock without writing the lock.

## 3. Declare repositories

Whoever maintains the workspace declares a repository, then clones and locks it:

```bash
gojo repo add <git-url> [--ref BRANCH]
gojo sync --update-lock            # clones, registers and locks it
gojo repo list
```

Teammates run `gojo sync --frozen` after pulling the workspace: it enforces
what the maintainer locked and never rewrites the lock.

## 4. Daily loop

```bash
gojo repo update                   # fast-forward the main clones; never merges
gojo worktree create <group> <repo> <task>
cd "$(gojo worktree path <group> <repo> <task>)"
# edit, test, commit, push, open the pull request, as usual
gojo worktree list                 # what you have open
gojo worktree remove <group> <repo> <task>   # after the PR is merged
```

`worktree remove` refuses uncommitted or unpushed work unless you pass `--force`.

## 5. Connect the MCP servers

```bash
gojo mcp clients                   # register the workspace's MCPs in Claude Code, Cursor, Claude Desktop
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
   happens in a worktree from `gojo worktree create`.
2. **No recursive submodule updates.** Never run `git submodule update
   --recursive` or `git pull --recurse-submodules` in the workspace. Use
   `gojo sync` and `gojo repo update`.
3. **Ask before you push.** gojo never pushes on its own. Review the diff,
   then push your branch yourself; an agent asks you first.

## 7. One change across two repositories

You add a field in `api` and use it in `web`. Both repositories are in group
`shop`, and the task is `123-add-coupon`.

```bash
cd ~/gojo/<name>
gojo doctor
gojo repo update
gojo worktree create shop api 123-add-coupon
gojo worktree create shop web 123-add-coupon
cd "$(gojo worktree path shop api 123-add-coupon)"   # change the API, test, commit, push, open PR 1
cd "$(gojo worktree path shop web 123-add-coupon)"   # use it in the web app, test, commit, push, open PR 2
gojo worktree list                                   # both worktrees, one task
```

Link the two pull requests and merge the `api` one first. After both merge:

```bash
gojo worktree remove shop api 123-add-coupon
gojo worktree remove shop web 123-add-coupon
gojo repo update
```

## Where to go next

- Everything else: the [README](../README.md) and the [runbook](runbook.md).
- MCP client details: [mcp-clients.md](mcp-clients.md).
- Stuck: run `gojo doctor`, then ask the workspace maintainer with its output.
