# Working with agents

The gojo plugin for Claude Code, skills, the managed `CLAUDE.md` section, hooks and the JSON commands agents use. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

gojo gives a Claude agent inside a workspace four things: skills that explain
the workflow, a generated `CLAUDE.md` section with the rules, hooks that enforce
them, and JSON commands it can parse.

## The gojo plugin for Claude Code

The simplest way to get the gojo skills and hooks in every workspace on a
machine, including sessions started inside a task worktree or a main clone, is
the `gojo@gojo` Claude Code plugin. Outside a gojo workspace Claude does not see
its skills. This repository is its marketplace:

```bash
claude plugin marketplace add gouravb20/gojo
claude plugin install gojo@gojo           # --scope project|local to limit it
```

`gojo setup` and `gojo sync` also offer to install it after the workspace trust
check (on a terminal they ask; in automation pass `--install-plugin`; `-y` alone
never installs it). Its skills are namespaced `/gojo:workspace`,
`/gojo:task-start`, `/gojo:mcp` and so on. Use either the plugin or the
standalone `gojo skills install` plus `gojo hooks install`, not both.

The [plugin reference](plugin.md) covers installing, updating and removing it,
every skill and hook it carries, how it relates to the standalone copies in
`~/.claude/skills` and in a workspace, cleaning up duplicates, troubleshooting
(including the `extraKnownMarketplaces` source conflict) and how the plugin is
built and evaluated.

## Skills, scoped to a workspace

`gojo-setup` runs from your home directory and lives in the Claude config home.
Every other bundled skill drives work inside a gojo workspace, so it installs
into a workspace or the gojo directory by default:

```bash
gojo skills install --scope workspace [name...]   # <workspace>/.claude/skills (default for these skills)
gojo skills install --scope directory [name...]   # ~/gojo/.claude/skills, for sessions started in ~/gojo
gojo skills install --scope user [name...]        # Claude config home; no name installs every skill
gojo skills list                                  # kind and every place each skill is installed
gojo skills show <name>                           # print one skill; this is how Claude loads a plugin skill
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
| `gojo-outputs` | HTML -> `artifacts/`, human Markdown -> `wiki/`, reviewed docs -> `context/`, docs about a repository -> a docs session |
| `gojo-publish` | dry run, then ask before `--apply`, then ask before `--push` |
| `gojo-heal` | turn a lesson into a proposal to fix the workspace's own guidance; apply it only after the user approves |

## Managed `CLAUDE.md` section

`gojo agents-md` (also run by `gojo sync`; `--no-agents` skips it) writes the
workspace rules and a repository table between `<!-- gojo:begin -->` and
`<!-- gojo:end -->` in the workspace `CLAUDE.md` (and `AGENTS.md` if it exists).
Everything outside the markers is yours. The table's Purpose column comes from
an optional `description` on each repository in `domain.json`. `--check` exits 1
when the block is stale; `gojo doctor` warns about it.

## Heal loop

Agents learn things that the workspace's own guidance should have told them: a
skill was wrong, a doc was missing, the user had to correct the same mistake
again. The heal loop turns such a lesson into a small proposal that a person
approves or rejects.

```mermaid
flowchart LR
  A[Session changes something] --> B[Stop hook asks once]
  B -->|a lesson applies| C[proposals/]
  B -->|nothing to report| D[Finish]
  C --> E{User decides}
  E -->|approve| F[Guidance edited, moved to applied/]
  E -->|reject| G[Moved to rejected/ with the reason]
```

It is off until the workspace has a heal folder. Ask the agent to "turn on the
heal loop" (the `gojo-heal` skill creates it) or run
`mkdir -p .gojo/heal/proposals`; remove the folder to turn it off. An existing
`.claude/heal/` is used when `.gojo/heal/` is absent, but `.claude/` is ignored
by Git, so those proposals stay on one machine.

- The `Stop` hook asks once per session, and only after a change: the session
  edited a workspace file with the file tools, or it runs in a task worktree that
  has a change or commit newer than the start of the session. Files changed only
  through shell commands from the workspace root are not noticed; the
  `gojo-task-finish` skill covers that case. The question is joined with the task
  notes reminder in one prompt.
- `gojo status` and `SessionStart` show how many proposals wait. They give only
  the number, never names or text. `gojo status --json` reports
  `heal: { path, pending }`, or `null` when the loop is off.
- `gojo publish` includes `.gojo/heal/`; proposals are shared, so they must not
  hold secrets or customer data.

gojo itself never writes or applies a proposal. That a person approves each one
is an instruction in the skill, not something gojo enforces: review the diff
before you commit it.

## Hooks

`gojo sync` installs these in `<workspace>/.claude/settings.local.json` (local,
ignored by Git; other settings and hooks are kept). `gojo hooks
[status|install|uninstall] [--scope workspace|user]` manages them by hand.

| Event | What it does |
|---|---|
| `SessionStart` | injects `gojo status` (identity, lock drift, active tasks, MCP health), the team skills in `.gojo/skills`, the open docs session of the current repository and the shared context for this place (`gojo context`), at most 150 lines; with the plugin, also the list of gojo's own skills |
| `SubagentStart` | plugin only: the same lists of skills for a subagent |
| `PreToolUse` Edit/Write/MultiEdit/NotebookEdit | blocks paths inside `repos/<group>/<repo>`, with the exact `gojo worktree create` command; also blocks the gateway token file |
| `PreToolUse` Bash and Monitor | blocks git writes in a main clone (same allowlist as `worktree guard`, follows `cd`, `git -C`, `--git-dir` and `--work-tree`) and any route to `~/.gojo.json` or `gojo env --export`; also blocks commands that name the MCP gateway token file and running the internal `mcp token` command. Inside a workspace it also blocks recording trust (`gojo trust`, or `--trust` on any gojo command; `gojo trust --show` and `--revoke` stay allowed), which is the user's decision. `Monitor` gets the same rules as `Bash`. The one command it approves by itself is `gojo skills show <name>`, for a bundled skill or a listed team skill, run through `Bash` inside a workspace with nothing added |
| `PreToolUse` file tools, Bash and Monitor, shared folders | see [Shared folders in the guard](#shared-folders-in-the-guard) |
| `PreToolUse` Bash and Monitor, destructive commands | inside a workspace, asks the user before `rm -rf` (folders a build recreates are exempt), a force push or remote branch delete, a git command that skips the hooks, SQL that drops, deletes or truncates data, or a BigQuery, Cloud Storage or S3 delete. `guards.destructive` in `domain.json` is `ask` (default), `deny` or `off`. Script files, aliases and here-document bodies are not inspected |
| `PreToolUse` Bash and Monitor, `gojo artifacts publish` | asks the user, in and outside a workspace, and names the folder and the repository it goes to when the command line says which workspace it is for. `--help` and the other `gojo artifacts` commands do not ask. `guards.destructive` does not change this. Script files, aliases and here-document bodies are not inspected |
| `PreToolUse` Read | blocks reading the credentials file and the gateway token file |
| `Stop` | once per stop, when a task worktree has changes newer than its notes; once per session, the heal check, when the workspace has a heal folder (see [Heal loop](#heal-loop)) |

The handlers are `gojo hook <event>` when `gojo` on PATH is this same
installation, and otherwise an absolute `'<node>' '<path>/gojo.mjs' hook <event>`,
so a missing or different `gojo` on PATH cannot silently switch the protections
off. Older entries are upgraded in place. `gojo doctor` runs the installed hook
command and FAILs when it cannot run. In a session outside a gojo workspace the
hooks only stop file edits in a workspace's main clone or shared folders, Git
writes in an organization's artifacts clone, and any reading of the gateway token
file, and ask before `gojo artifacts publish`. The Bash check reads the command line itself: besides git writes it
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

### Shared folders in the guard

| Where a write goes | What the guard does |
|---|---|
| `git push` from the scratch copy of a docs session | refuses it: that copy is never pushed, `gojo docs finish` sends its docs |
| a doc in the code of a repository with an open docs session (its main clone, or its scratch copy) | refuses it and names the path in the docs folder to write instead. `GOJO_DOCS_DIR` only chooses between several open sessions |
| the worktree of a docs session | allows only the context folder; Git writes are done by `gojo docs finish` |
| the shared context folder | allows Markdown, Mermaid, SVG and PNG, up to 1 MiB per file and 8 MiB per repository. A file of another type that Git already tracks stays editable and may move within the folder (`mv`, `git mv`) under the same extension, but not into `repos/`. In a docs session it is refused: such files are changed in the workspace itself. The generated `repos.md` is changed with `gojo context update`. In a workspace from before 0.42.0, which uses `docs/`, the type and size rules hold only below `docs/repos/` and in the worktree of a docs session |
| the organization's shared artifacts clone | allows only the folder of the session's own workspace, through `artifacts/` or by its real path; other folders, the top of the clone, `.git` and Git writes are refused, `gojo artifacts publish` sends the folder |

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
the local notes and only deletes a branch Git considers merged. It also refuses
the worktree of an open docs session, because `gojo docs finish <session>
--cleanup` is what checks that the docs were sent; `--force` removes it with the
docs that were not sent. `worktree prune` forgets worktrees whose folder vanished; `--merged` lists (and with
`--apply` removes) clean worktrees whose commits all reached the branch
`domain.json` declares for the repository, and says why it keeps each other one.
Work pushed to its own branch is not merged, and older worktrees without a
recorded base commit are never auto-removed. `foreach`
without `--task` runs in every main clone and refuses git writes there.
`repo update` (and `repos update`) only fast-forwards the declared ref to
`origin/<ref>`. A clone checked out on another branch is skipped without a fetch
(`on branch main, declared ref develop`), so a local branch is never moved to a
different ref. A detached clone moves only when its commit is an ancestor of the
new tip. Dirty clones are skipped. Git runs non-interactively with a 120-second
limit. Any skip or error makes the command exit 1 with a reason per repository;
`--json` prints one array of `{path, status, reason, from, to}`. It never writes
the lock: re-pinning is `gojo sync --update-lock`. A workspace that follows origin
(see [follow.md](follow.md)) runs the same update on `gojo start`, `gojo sync`
and, throttled, at session start; fetches run in parallel, `--quiet` prints nothing,
and a pinned repository only moves when named.

Exit codes: `0` success; `1` an error or a failed check (`doctor` with a FAIL
row, `status`/`worktree whoami` outside a workspace, `foreach` with a failing
run, `agents-md --check` with a stale block, `repo update` with a fetch error).
`--json` output goes to stdout; warnings and the `==> workspace:` line go to
stderr.
