# Working with agents

The gojo plugin for Claude Code, skills, the managed `CLAUDE.md` section, hooks and the JSON commands agents use. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

gojo gives a Claude agent inside a workspace four things: skills that explain
the workflow, a generated `CLAUDE.md` section with the rules, hooks that enforce
them, and JSON commands it can parse.

## The gojo plugin for Claude Code

The simplest way to get every gojo skill in every session, including sessions
started inside a task worktree or a main clone, is the `gojo` plugin. This
repository is its marketplace:

```bash
claude plugin marketplace add gouravb20/gojo
claude plugin install gojo@gojo           # --scope project|local to limit it
```

`gojo sync` and `gojo setup` also offer to install this official plugin after
the workspace trust check. On a terminal they ask first; in automation pass
`--install-plugin` to consent explicitly (`-y` alone never installs it). They
run `claude plugin install gojo --marketplace gouravb20/gojo --scope user` and
verify that Claude enabled it. `--no-plugins`, `--no-agents` and `--frozen`
skip the offer. If Claude is unavailable, the marketplace source conflicts, or
Claude asks for a separate command confirmation, gojo warns and retains the
standalone skills and hooks instead of forcing the install. If Claude reports
that the old `gojo` marketplace source conflicts and its local directory no
longer exists, gojo removes only that stale registration through Claude's CLI
and retries; a live or different source is never replaced implicitly.

The skills are then namespaced by the plugin: `/gojo:workspace`,
`/gojo:task-start`, `/gojo:cross-repo-change`, `/gojo:task-finish`,
`/gojo:repo-onboard`, `/gojo:mcp`, `/gojo:doctor`, `/gojo:outputs`,
`/gojo:publish` and `/gojo:setup`. Claude also picks them up from their
descriptions without the slash command. Everything except `setup` checks
`gojo status --json` first and stops outside a gojo workspace, so a user-wide
install is inert elsewhere. `claude plugin update gojo@gojo` follows gojo
releases: the plugin's version is the package version.

The plugin carries the skills and the gojo hooks (`SessionStart`, `PreToolUse`
and `Stop`; `PreToolUse` has `onFailure: block`). Each runs the plugin's
launcher, `sh hooks/gojo-hook.sh <event>`, which runs `gojo hook <event>`. The
launcher finds gojo and its node on PATH, then in the usual install directories
(`/opt/homebrew/bin`, `/usr/local/bin`, `/home/linuxbrew/.linuxbrew/bin`,
`~/.npm-global/bin`, `~/.local/bin`, `~/.volta/bin`, `~/bin`), or at
`GOJO_BIN` if you set it in Claude Code's settings `env`. So Claude Code opened
from the Dock, with a minimal PATH, still runs the guard. If gojo cannot be
found, `PreToolUse` blocks tools only inside a gojo workspace (found from the
session directory or `CLAUDE_PROJECT_DIR`, or `GOJO_WORKSPACE`) and
`SessionStart` says why. Everywhere else the hooks do nothing, so a missing
gojo no longer blocks every session. On Windows the plugin hooks need Git
Bash, which Claude Code uses for shell-form hooks by default. Without Git Bash,
use the standalone `gojo hooks install` instead. Use either the plugin or the
standalone `gojo skills install` plus `gojo hooks install`, not both, or Claude
sees each skill and each hook twice. gojo checks for you: it runs `claude
plugin list --json` (read-only, 5 second timeout; no Claude CLI means no plugin
is detected) and, when the enabled plugin applies to the directory,
`gojo skills install` refuses, `gojo hooks install` skips, and `gojo sync`
skips the bundled skills and the workspace hooks (custom non-gojo skills still
sync). If the Claude CLI is present but cannot answer, `skills install` and
`hooks install` stop without changing anything, and `sync` warns that standalone
hooks may duplicate the plugin's.
`plugins/gojo` is generated from `skills/` by `node scripts/build-plugin.mjs`
(edit `skills/`, rebuild, commit both; `tests/plugin.test.sh` and the release
gate fail when it is stale or lags the package version).

`plugins/gojo/evals/` holds hand-written eval cases in the `claude plugin
eval` format (orientation, `gojo start`, the `gojo finish` plan, apply and
cleanup, legacy tasks, doctor, repo onboarding, setup and the
outside-a-workspace stop), graded by an LLM judge. Running them calls a model
and costs tokens, so they are not part of the shell suite or the publish
workflow. They run in CI by manual dispatch of `plugin-evals.yml` (see
[CI](ci.md)). Locally:
`claude plugin eval plugins/gojo --max-cost-usd 2` (add `--ablation none` to
skip the no-plugin baseline). The suite checks offline that every command the
cases name exists.

## Skills, scoped to a workspace

`gojo-setup` runs from your home directory and lives in the Claude config home.
Every other bundled skill drives work inside a gojo workspace, so it installs
into a workspace or the gojo directory by default:

```bash
gojo skills install --scope workspace [name...]   # <workspace>/.claude/skills (default for these skills)
gojo skills install --scope directory [name...]   # ~/gojo/.claude/skills, for sessions started in ~/gojo
gojo skills install --scope user [name...]        # Claude config home; no name installs every skill
gojo skills list                                  # kind and every place each skill is installed
```

`gojo new` already copies them into the workspace. Claude Code loads project
skills from the directory where the session started up to the repository root,
so a session started in a task worktree or a main clone (separate repositories)
does not see the workspace's skills. Install them at user level
(`--scope user`) if you work from those directories: every skill checks
`gojo status --json` first and stops outside a workspace, and states the
minimum gojo version (0.11.0), so a user-level copy stays inert everywhere
except inside a gojo workspace.

| Skill | Use |
|---|---|
| `gojo-workspace` | orientation: where you are, where code, notes and outputs go |
| `gojo-task-start` | create a task and its worktrees; never edit a main clone |
| `gojo-cross-repo-change` | one change across repositories: one worktree each, shared plan, merge order |
| `gojo-task-finish` | test, commit, push, open PRs, record links, remove worktrees |
| `gojo-repo-onboard` | add a repository, lock it, update the repository map |
| `gojo-mcp` | find and fix missing connectors; the user types credentials |
| `gojo-doctor` | sort `doctor` output into "safe for the agent" and "needs the user" |
| `gojo-outputs` | HTML -> `artifacts/`, human Markdown -> `wiki/`, agent context -> `docs/` |
| `gojo-publish` | dry run, then ask before `--apply`, then ask before `--push` |

## Managed `CLAUDE.md` section

`gojo agents-md` (also run by `gojo sync`; `--no-agents` skips it) writes the
workspace rules and a repository table between `<!-- gojo:begin -->` and
`<!-- gojo:end -->` in the workspace `CLAUDE.md` (and `AGENTS.md` if it exists).
Everything outside the markers is yours. The table's Purpose column comes from
an optional `description` on each repository in `domain.json`. `--check` exits 1
when the block is stale; `gojo doctor` warns about it.

## Hooks

`gojo sync` installs these in `<workspace>/.claude/settings.local.json` (local,
ignored by Git; other settings and hooks are kept). `gojo hooks
[status|install|uninstall] [--scope workspace|user]` manages them by hand.

| Event | What it does |
|---|---|
| `SessionStart` | injects `gojo status` (identity, lock drift, active tasks, MCP health) |
| `PreToolUse` Edit/Write/MultiEdit/NotebookEdit | blocks paths inside `repos/<group>/<repo>`, with the exact `gojo worktree create` command; also blocks the gateway token file |
| `PreToolUse` Bash and Monitor | blocks git writes in a main clone (same allowlist as `worktree guard`, follows `cd` and `git -C`) and any route to `~/.gojo.json` or `gojo env --export`; also blocks commands that name the MCP gateway token file and running the internal `mcp token` command. Inside a workspace it also blocks recording trust (`gojo trust`, or `--trust` on any gojo command; `gojo trust --show` and `--revoke` stay allowed), which is the user's decision. `Monitor` gets the same rules as `Bash` |
| `PreToolUse` Read | blocks reading the credentials file and the gateway token file |
| `Stop` | once per stop, when a task worktree has changes newer than its notes |

The handlers are `gojo hook <event>` when `gojo` on PATH is this same
installation, and otherwise an absolute `'<node>' '<path>/gojo.mjs' hook <event>`,
so a missing or different `gojo` on PATH cannot silently switch the protections
off. Older entries are upgraded in place. `gojo doctor` runs the installed hook
command and FAILs when it cannot run. Outside a gojo workspace the hooks do
nothing. The Bash check reads the command line itself: besides git writes it
denies obvious writes into a main clone (`>`, `>>`, `tee`, `sed -i`, `cp`, `mv`,
`rm`, `touch`, `mkdir`). It is a guard, not a sandbox: a script that writes
files on its own is not inspected. If a hook itself errors, the error (event,
tool and message, never the input) goes to `hook-errors.log` in gojo's state
directory (last 200 lines), and `gojo doctor` warns about entries from the last
7 days. `PreToolUse` then fails closed for Edit, Write, MultiEdit, NotebookEdit,
Bash and Monitor (the action is denied with a pointer to the log) and allows other
tools; unreadable hook input, `SessionStart` and `Stop` never block. Claude reads the settings of the checkout it
starts in: a session started
inside a main clone or task worktree does not load the workspace's
`settings.local.json`. Use `gojo hooks install --scope user` (it writes
`~/.claude/settings.json`) to cover those; the hooks stay inert outside a
workspace.

Which tools reach the handler is decided by the hook's matcher. The plugin's
`PreToolUse` matcher is `Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|Read`;
the entry that `gojo hooks install` and `gojo sync` write into settings files is
`Edit|Write|MultiEdit|NotebookEdit|Read|Bash|Monitor`. An install made before
`Monitor` was added picks up the new matcher on its next `gojo sync` or
`gojo hooks install`. A guard denial is also counted locally (time,
tool and a fixed category, never the command or path) so `gojo metrics` can
report guard blocks; see [pilot measurement](../maintainers/pilot-measurement.md).

## Commands for agents

```bash
gojo status [--json]            # workspace, here (workspace|main|worktree), lock/repo drift, worktrees, tasks, MCP, agent setup
gojo doctor --json              # {ok, failures, warnings, checks[{level, text}]}
gojo mcps --json                # also: gojo repo list --json, gojo worktree list --json
gojo task start <id> --repo G/a --repo G/b --worktrees [--branch NAME]
                                # one worktree per repo, one branch (default: the task id), recorded in the task notes
gojo task status <id> [--json]  # per-repo worktree path, branch, dirty, unpushed
gojo task note <id> "text"      # dated line under the task's Notes
gojo task done <id> --cleanup   # complete; remove clean, pushed worktrees (others stay, reported)
gojo foreach [--task T] [--repo G/r]... [--json] -- <command...>
gojo worktree remove <group> <repo> <task> [--force]
gojo worktree prune [--merged] [--apply]
gojo repo update [group/repo] [--ff-only]
```

`worktree remove` refuses uncommitted changes, commits that are on no remote,
worktrees gojo did not create, and being run from inside the worktree; it keeps
the local notes and only deletes a branch Git considers merged. `worktree
prune` forgets worktrees whose folder vanished; `--merged` lists (and with
`--apply` removes) clean worktrees whose commits all reached their base (older
worktrees without a recorded base commit are never auto-removed). `foreach`
without `--task` runs in every main clone and refuses git writes there.
`repo update` (and `repos update`) only fast-forwards the declared ref to
`origin/<ref>`. A clone checked out on another branch is skipped without a fetch
(`on branch main, declared ref develop`), so a local branch is never moved to a
different ref. A detached clone moves only when its commit is an ancestor of the
new tip. Dirty clones are skipped. Git runs non-interactively with a 120-second
limit. Any skip or error makes the command exit 1 with a reason per repository;
`--json` prints one array of `{path, status, reason, from, to}`. It never writes
the lock: re-pinning is `gojo sync --update-lock`.

Exit codes: `0` success; `1` an error or a failed check (`doctor` with a FAIL
row, `status`/`worktree whoami` outside a workspace, `foreach` with a failing
run, `agents-md --check` with a stale block, `repo update` with a fetch error).
`--json` output goes to stdout; warnings and the `==> workspace:` line go to
stderr.
