---
name: gojo-setup
description: Set up a machine and a fresh gojo workspace from the home directory - reuse or install the gojo CLI, create a named workspace (default ~/gojo/gojo), copy or select its environment, sync, configure and verify it. Use for "set up gojo", "new gojo workspace", "onboard this machine with gojo", "/gojo-setup", or when gojo doctor reports a broken setup. Never creates or uses a .claude-home directory.
---

# gojo setup

Sets up gojo from scratch. Always start from the home directory: it carries no
project settings, hooks or MCP config that could leak into the new workspace.

## Rules

- Work from `$HOME`. If the session started elsewhere, `cd ~` first and say so.
- Never create, use or point anything at a `.claude-home` directory. Claude Code
  keeps its state in `~/.claude` (or `CLAUDE_CONFIG_DIR`); workspace skills go to
  `<workspace>/.claude/skills`. If `CLAUDE_CONFIG_DIR` points at a `.claude-home`,
  stop and ask the user to unset it.
- Never print credentials. They live in `~/.gojo.json` (0600) and are entered by
  the user through `gojo add-mcp` or `gojo mcp import`.
- Do not start the MCP gateway (`gojo mcp up`) unless the user asks.
- Show the plan (team, username, workspace name/path, environment) and get a yes before step 3.

## Steps

1. **CLI.** Reuse Gojo if it is already on `PATH` (`command -v gojo`). If missing,
   pick by platform:
   - macOS: `brew install gouravb20/tap/gojo`, or
     `npm install -g @gouravb20/gojo`.
   - Linux: `npm install -g @gouravb20/gojo`. Homebrew works too, but its tap
     can lag the npm release. If distribution Node makes npm's prefix
     `/usr/local` and the install fails with EACCES, set
     `npm config set prefix ~/.npm-global` and add `~/.npm-global/bin` to
     `PATH` — never use `sudo`.
   - Source checkout: clone to `~/src/gojo`, never `~/gojo` (that is the
     workspace home), then run `node ~/src/gojo/gojo.mjs`.
   Node 18 runs the CLI; Node 20+ is recommended because some MCP stdio servers
   need it (Ubuntu 24.04 ships Node 18 — install Node 20 from NodeSource or
   nvm). Do not recheck the version or upgrade during normal setup. If the user
   asks to upgrade a Homebrew installation, use `brew upgrade gojo`.
2. **Check the machine.** `gojo settings show` (current default workspace and
   environment), `gojo profile list` (available environments), and
   `echo "${CLAUDE_CONFIG_DIR:-unset}"`.
   If `GOJO_WORKSPACE` is exported in the shell profile, tell the user: it
   overrides the workspace recorded by `gojo new`.
3. **Create the workspace.** Ask for the **team name first**. It becomes the
   shared `<teamName>` branch. Then ask for the **username**: it becomes the
   `<username>/<os>` branch (default: `gojo settings show` username, else the OS
   account). The username is machine-local and stored in `~/.gojo/settings.json`,
   never in the shared `domain.json`. Then ask for the workspace name; default
   `gojo` (path `~/gojo/gojo`). Pass the team and username explicitly with
   `--team <teamName> --user <username>` in every example/non-interactive run.
   - With an existing environment directory to copy in:
     `gojo new <name> --team <teamName> --user <username> --env-from <environment-dir>`
   - With a named environment already known to gojo:
     `gojo new <name> --team <teamName> --user <username> --profile <environment>`
   - Otherwise: `gojo new <name> --team <teamName> --user <username>` (uses the bundled `base` environment).
   `gojo new` refuses a non-empty target, records the workspace in
   `~/.gojo/settings.json` (it becomes the default only when it is the first
   workspace, when the default is stale, or with `--default`), installs gojo's
   skills into the workspace and runs the first sync. Add `--no-plugins` when
   the environment's mandatory plugins cannot be installed yet, `--no-mcp`
   when the user does not want MCP work or the gateway during setup — a plain
   sync starts the gateway when the environment enables MCP — and `--no-agents`
   to skip the managed `CLAUDE.md` block and hooks.
4. **Configure.** `cd ~/gojo/<name> && gojo configure -y --no-mcp` (drop
   `--no-mcp` only when the user asked for MCPs during setup). Read the
   environment checks it reports; fix or report each failing one. Optional
   tools by feature (gcloud ADC, SSH key, apm) are listed in the README's
   Requirements section. Orca and
   herdr are optional: mention `gojo orca install` and `gojo herdr` as
   available commands, but do not prompt for them, probe them, or install
   them during setup.
5. **Verify.** `gojo doctor` exits 0 with no `WARN` or `FAIL` row — do not
   require every line to be `ok`; a `SKIP` row (for example offline-only
   output) is informational. Include "no .claude-home shim" among the checks.
   Also run `gojo mcps` (available / needed / configured counts) and
   `gojo profile list`: the environment shows its resolution kind — `workspace`
   for one copied in with `--env-from` or created with `--in-domain`,
   `bundled` for `base` or another packaged name, `home` for one under
   `~/.gojo/profiles`. For automation or CI, use `gojo doctor --strict` (or
   `GOJO_STRICT=1`) as the gate: it exits 1 on actionable warnings while a
   plain doctor would exit 0; never parse doctor text to decide success.
6. **MCPs (optional).** `gojo mcp clients` registers the declared MCPs in Claude
   Code, Cursor, and Claude Desktop without starting the gateway (registration
   is not gated by `mcp.enabled`; only the user decides whether to run it).
   To add a route, use `gojo add-mcp <name> --no-start`; the user enters
   credentials interactively. For a non-interactive run, put the route's
   required credential names in the environment and pass `--no-start`
   (`CORALOGIX_QA_AUTHORIZATION=... gojo add-mcp coralogix-qa --no-start`);
   values go to the mode-0600 store and must never be printed, logged, or
   pasted into the conversation. `gojo mcp status` is the read-only check;
   `gojo mcp up` starts the gateway and is run only when the user asks.
7. **Report.** Workspace path, environment, doctor result, MCP counts, and
   anything skipped (plugins, gateway, credentials) with the command that
   finishes it.

## Recovery

- `gojo new` failed partway: run the exact command it printed,
  `gojo new <name> --resume --path <dir>`, after fixing the named cause (SSH
  access, Git identity, APM, unreachable repository). Resume reuses the
  recorded options, never overwrites existing files and never deletes or rolls
  back user work; the marker is
  `<workspace>/.gojo/incomplete-setup.json` and disappears only on success.
  Never delete the workspace yourself.
- `gojo new` says the directory is not empty and there is no valid marker: pick
  another name, or have the user move the old directory aside. Never delete it
  yourself.
- `gojo doctor` fails on `.claude-home`: remove the shim directory or symlink
  after the user confirms nothing still uses it (`ps eww -ax | grep .claude-home`).
- Team was not set: `gojo branch --team <teamName>`.
- Wrong username branch: `gojo settings set username <username>`, then
  `gojo branch` (or `gojo branch --user <username>` to switch and remember it).
- Wrong workspace is active: `gojo workspaces use <name>` (or
  `gojo settings set workspace <path>`), and unset any exported
  `GOJO_WORKSPACE`. Commands run inside a workspace operate on that workspace;
  the `==> workspace:` stderr line names the effective one.

<!-- pending: items 2 (resume) and 4 (--strict) describe intended final behavior -->
