# The gojo plugin for Claude Code

What the `gojo` Claude Code plugin is, how it gets installed, what it contains,
how it relates to the standalone skill and hook copies gojo can also install,
and how to fix the common problems. The shorter overview of everything gojo
gives an agent is in [agents](agents.md); every reference page is listed in the
[index](index.md).

## What it is

`gojo@gojo` is an official Claude Code plugin published from this repository,
which doubles as its marketplace (`gouravb20/gojo`). It gives Claude Code:

- **ten skills** that explain the gojo workflow to the agent, and
- **the gojo hooks** that enforce the workspace rules (read-only main clones, no
  reading of the credential store, no agent-run trust, and so on).

The plugin is for work inside a gojo workspace. In any other session Claude does
not see the skills, and the hooks only stop two things: editing a workspace's
main clone from outside, and reading the MCP gateway's token file.

The plugin is a thin layer: every skill drives the `gojo` CLI and every hook
runs `gojo hook <event>`. The gojo CLI must therefore be installed separately
(`brew install gouravb20/tap/gojo` or `npm i -g @gouravb20/gojo`). The plugin's
version is always the gojo package version it was built from.

Why a plugin rather than files copied into each workspace: Claude Code loads a
workspace's `.claude/skills` and `.claude/settings.json` only for sessions
started at the workspace root. Sessions started inside a main clone
(`repos/...`) or a task worktree would otherwise see no gojo skills and no
guard. A user-scope plugin loads in every session, and Claude Code has no
setting that limits a plugin to some folders. So the plugin's hooks look for a
gojo workspace themselves, and its skills are hidden from Claude until the
`SessionStart` hook finds one ([below](#skills)).

## Installing

### Automatically, through `gojo setup` or `gojo sync`

From gojo 0.34, `gojo setup` and top-level `gojo sync` offer the plugin when it
is not already enabled:

```text
install the gojo Claude Code plugin (skills and guard hooks from gouravb20/gojo)? [Y/n]
```

- The offer comes after the workspace trust check, and, in `setup`, after the
  declared tools are installed, so a fresh machine can get Claude Code and then
  the plugin in one run.
- On a terminal gojo asks first. Without a terminal, or in automation, pass
  `--install-plugin` to consent explicitly. `-y` on its own never installs the
  plugin, because it changes machine-wide Claude configuration.
- `--no-plugins`, `--no-agents` and `--frozen` skip the offer. `gojo init` and
  `gojo new` never show it.
- On yes, gojo runs Claude's own CLI,
  `claude plugin install gojo --marketplace gouravb20/gojo --scope user`,
  without `--yes`, so anything Claude itself wants confirmed is still asked.
  It then reads `claude plugin list --json` to verify the plugin is enabled.
- If the Claude CLI is missing, the install fails, or Claude asks for a
  confirmation that cannot be given, gojo prints a warning and keeps the
  standalone skills and hooks, so the workspace is never left unguarded.

```bash
gojo setup                     # asks on a terminal
gojo sync --install-plugin     # explicit consent, e.g. in a script
gojo setup -y --install-plugin # non-interactive setup including the plugin
```

### Manually

```bash
claude plugin marketplace add gouravb20/gojo
claude plugin install gojo@gojo            # user scope: every workspace on this machine
claude plugin install gojo@gojo --scope project   # or project|local to limit it
```

Restart Claude Code after installing so the running session loads it.

### Checking

```bash
claude plugin list                 # gojo@gojo should show as enabled
claude plugin list --json          # machine-readable: id, version, scope, enabled
gojo skills list                   # every standalone copy of each gojo skill
```

### Updating and removing

```bash
claude plugin update gojo@gojo     # follow new gojo releases
claude plugin uninstall gojo@gojo  # then run gojo sync to restore the workspace copies
```

After uninstalling, `gojo sync` puts the workspace skills and hooks back.
For sessions started inside a main clone or task worktree, also run
`gojo skills install --scope user` and `gojo hooks install --scope user`.

Keep the plugin version in step with the gojo CLI, and upgrade the CLI first.
The plugin needs a CLI of at least its own version to show its skills to Claude;
with an older CLI only the `/gojo:<name>` commands you type work. A much older
plugin may describe commands or flags the CLI no longer has.

## What it contains

### Skills

You can type `/gojo:<name>` in any session. Every skill except `setup` runs
`gojo status --json` first and stops outside a gojo workspace.

Claude picks a skill by itself only inside a gojo workspace:

- Every plugin skill sets `disable-model-invocation: true`, so Claude Code does
  not offer it to Claude. Outside a workspace the skills take no context and are
  never used by accident.
- Inside a workspace the `SessionStart` hook lists the skills (all except
  `setup`) with what each is for. Claude loads one with `gojo skills show
  <name>`. The guard hook approves exactly that command, so you are not asked;
  a longer command that contains it goes through the usual permission question.
- The team's own skills in `.gojo/skills/` are listed and approved the same way,
  also in a main clone or a task worktree; see
  [team skills](context.md#team-skills).
- A subagent gets the same list when it starts. A session that started somewhere
  else and moved into a workspace later does not; `gojo skills list` and
  `gojo skills show <name>` work there too.

| Plugin skill | Standalone name | Use it to |
|---|---|---|
| `/gojo:workspace` | `gojo-workspace` | Orient a session: where code, notes and outputs go, what is read-only |
| `/gojo:task-start` | `gojo-task-start` | Start a task: pick repositories, create the task worktrees |
| `/gojo:cross-repo-change` | `gojo-cross-repo-change` | Plan and carry out one change across several repositories |
| `/gojo:task-finish` | `gojo-task-finish` | Finish a task: tests, push, linked pull requests, cleanup |
| `/gojo:repo-onboard` | `gojo-repo-onboard` | Add a repository to the workspace |
| `/gojo:mcp` | `gojo-mcp` | Diagnose and fix a missing or failing MCP connector |
| `/gojo:doctor` | `gojo-doctor` | Sort `gojo doctor` output into agent fixes and user actions |
| `/gojo:outputs` | `gojo-outputs` | Decide where reports, pages and documents are written |
| `/gojo:publish` | `gojo-publish` | Share the workspace as a Git superproject |
| `/gojo:heal` | `gojo-heal` | Propose, review and apply fixes to the workspace's own guidance |
| `/gojo:setup` | `gojo-setup` | Set up a machine and a fresh workspace from the home directory. Only when you type it |

The plugin and standalone skills are the same text. `plugins/gojo/skills` is
generated from `skills/` in this repository. The standalone copies are not
hidden: Claude Code offers them wherever they are installed.

### Hooks

Each hook runs the plugin's launcher, `sh hooks/gojo-hook.sh <event>`, which
runs `gojo hook <event>`:

| Event | Matcher | Purpose |
|---|---|---|
| `SessionStart` | `startup\|resume\|clear\|compact\|fork` | Lists the skills, and tells the agent it is in a gojo workspace, what the rules are and which [shared context](context.md#what-agents-see) applies here |
| `PreToolUse` | `Bash\|Monitor\|Edit\|Write\|MultiEdit\|NotebookEdit\|Read` | The guard. Fails closed (`onFailure: block`): a guard that cannot run denies the tool call |
| `Stop` | none | End-of-turn checks: task notes, and the once-per-session [heal check](agents.md#heal-loop) |
| `SubagentStart` | none | Gives a subagent the list of skills |

The launcher finds gojo and the node it needs on `PATH`, then in the usual
install directories (`/opt/homebrew/bin`, `/usr/local/bin`,
`/home/linuxbrew/.linuxbrew/bin`, `~/.npm-global/bin`, `~/.local/bin`,
`~/.volta/bin`, `~/bin`), or at `GOJO_BIN` if you set it in Claude Code's
settings `env`. Claude Code opened from the Dock, with a minimal `PATH`, still
runs the guard. If gojo cannot be found at all, `PreToolUse` blocks tools only
inside a gojo workspace and `SessionStart` says why; everywhere else the hooks
do nothing.

On Windows the plugin hooks need Git Bash, which Claude Code uses for hooks by
default. Without it, use the standalone `gojo hooks install`. Commands Claude
runs through the PowerShell tool are not guarded.

## The plugin and the standalone copies

gojo can supply the same skills and hooks without the plugin, as plain files.
Use **one way, not both**: otherwise Claude sees every skill twice (for example
both `/gojo:mcp` and `/gojo-mcp`) and runs every hook twice.

There are four places a gojo skill can come from:

| Where | Shows up as | Put there by | Cleaned up when the plugin is enabled? |
|---|---|---|---|
| The plugin (`~/.claude/plugins/cache/gojo/gojo/<version>/skills`) | `/gojo:<name>` | `claude plugin install`, or `gojo setup`/`gojo sync` | It is the plugin |
| Claude home (`~/.claude/skills/gojo-*`) | `/gojo-<name>` | `gojo skills install --scope user`, or older `gojo setup` runs | **No.** Remove these yourself (below) |
| The gojo directory (`~/gojo/.claude/skills/gojo-*`) | `/gojo-<name>` in sessions started in `~/gojo` | `gojo skills install --scope directory` | **No.** Remove these yourself |
| A workspace (`<workspace>/.claude/skills/gojo-*`) | `/gojo-<name>` at the workspace root | `gojo sync`, from a `domain.json` `skills` entry | Bundled names from a `"target": "skills"` source are skipped. A copy the workspace vendors under a `"target": "claude"` source (for example `.gojo/claude/skills/gojo-setup`) is still copied |

How gojo avoids creating duplicates: it runs `claude plugin list --json`
(read-only, five-second timeout; no Claude CLI means no plugin) and, when
`gojo@gojo` is enabled for the directory:

- `gojo skills install` refuses and changes nothing;
- `gojo hooks install` skips;
- `gojo setup` does not offer the separate user-scope hooks;
- `gojo sync` skips the bundled skills from a `"target": "skills"` source and
  the workspace hooks. Custom, non-gojo skills still sync.

If the Claude CLI is present but cannot answer, `skills install` and
`hooks install` stop without changing anything, and `sync` warns that the
standalone copies may duplicate the plugin's.

gojo never deletes copies it installed earlier. After moving to the plugin,
remove the old standalone ones:

```bash
gojo skills list                                   # see where each copy is
rm -rf ~/.claude/skills/gojo-{cross-repo-change,doctor,mcp,outputs,publish,repo-onboard,setup,task-finish,task-start,workspace}
```

Then restart Claude Code. If a workspace vendors a gojo skill under its own
`.gojo/claude/skills` (or another `"target": "claude"` source), remove it from
that source and commit the change; otherwise every `gojo sync` copies it back.

## Troubleshooting

**`Cannot add marketplace "gojo": its source doesn't match its
extraKnownMarketplaces entry in user or managed settings`**
Your Claude settings already register a marketplace called `gojo` with a
different source, typically a local checkout that has since been moved or
deleted. From gojo 0.34, `gojo setup` and `gojo sync` repair this on their
own when the registered source is a local directory that no longer exists:
they run `claude plugin marketplace remove gojo` and retry the install. A source
that still exists, or a remote one, is never replaced for you. To fix it by
hand:

```bash
claude plugin marketplace list                 # see what "gojo" points to
claude plugin marketplace remove gojo
claude plugin install gojo --marketplace gouravb20/gojo --scope user
```

If the entry comes from managed (organization) settings, ask whoever manages
them.

**`gojo sync` says `gojo@gojo supplies them`, but the plugin is not in
`claude plugin list`.** A stale registration can make detection disagree with
what Claude actually loads. Trust `claude plugin list`; reinstall as above.

**Skills appear twice.** A standalone copy is still installed; see
[The plugin and the standalone copies](#the-plugin-and-the-standalone-copies).

**Claude does not use the gojo skills.** Claude sees them only in a session
that started inside a gojo workspace; `gojo status` there must work. If it does,
the CLI is probably older than the plugin: compare `gojo --version` with
`claude plugin list`, and upgrade the CLI.

**Tools are blocked with a note that gojo cannot be found.** Install the gojo
CLI, or set `GOJO_BIN` to its full path in Claude Code's settings `env`, then
restart Claude Code.

**The plugin describes a command the CLI rejects.** The plugin and CLI versions
differ. Run `claude plugin update gojo@gojo` and `brew upgrade gojo` (or
`npm i -g @gouravb20/gojo`).

## For maintainers

`plugins/gojo` is generated by `node scripts/build-plugin.mjs` from `skills/`,
`scripts/plugin-hook.sh` and the package version: edit the sources, rebuild,
and commit both. `node scripts/build-plugin.mjs --check`, `tests/plugin.test.sh`
and the release gate fail when the generated plugin is stale or lags the
package version. `plugins/gojo/evals/` holds hand-written `claude plugin eval`
cases; they call a model, so they run only by manual dispatch of
`plugin-evals.yml` or locally with
`claude plugin eval plugins/gojo --max-cost-usd 2` (see [CI](ci.md)).
