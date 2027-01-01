# Trusting shared workspace content

The per-machine trust gate for what a shared workspace would run. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

A workspace you clone can make gojo run things on your machine: environment
`checks`, declared `tools` (each tool's check command and install command),
repository `test` commands (run by `gojo finish --apply`), APM
and marketplace installs, Git plugins, hooks and Claude assets, MCP routes and
bundles. Before running any of that, gojo shows what the
workspace would run and asks:

    Trust this workspace and run these? [y/N]

The answer is recorded per machine in `$GOJO_STATE_DIR/trust.json` (mode 0600),
keyed by the workspace's real path, and it covers exactly what was shown. When a
pull or an edit adds something new, gojo asks again and shows the difference.
Trust is never shared through Git.

- `gojo trust --show [--json]` lists what the workspace would run and whether
  this machine trusts it; `gojo trust` records it; `gojo trust --revoke` forgets it.
- `--trust` on `new`, `init`, `clone`, `sync` and `setup` records trust without
  asking. `-y` does not grant trust, install declared tools, or create SSH
  keys. Those actions need an interactive yes or their own flag (`--trust`,
  `--install-tools`, or `--create-ssh-key`).
- Without a terminal, or with `--json`, an untrusted workspace fails closed:
  `<workspace> is not trusted: review with gojo trust --show, then run gojo trust
  (or pass --trust)`. Nothing from it has run at that point.
- `gojo new` trusts the environment you chose for it. `gojo clone <url>`, which
  fetches someone else's content, asks once, and the clone is that consent: a
  short summary ("This workspace will: offer to install 2 tools (...), register 3
  MCP servers (...), ...") followed by `Continue? [Y/n]`, where Enter means yes.
  `gojo clone --review` shows every command and defaults to no. For scripts and
  CI, `--trust` or `GOJO_TRUST=1` (honoured by `clone` only) answers yes; without
  a terminal and without one of them the clone stops before anything runs, and
  `-y` never answers. An accepted clone is put in source mode (below).
- `gojo add-mcp <name>` requires the workspace to be trusted already, then
  records the route you named, so `VAR=... gojo add-mcp <name> --no-start` works
  without a prompt.
- On the first run after upgrading, workspaces already registered on this
  machine are trusted as they are. Anything added later needs a review.

The review covers what runs. It lists the team's skills for information only.
`gojo trust --show` also names the organization's artifacts repository, its branch
and the workspace's folder, as `content, never run; not part of trust`: `gojo
sync` clones and links it without running anything from it. A change of the profile that names the
repository is part of the review like any change of the profile, when the
workspace runs anything at all.

## Trust modes

Each workspace has a mode on each machine, stored in `<state>/trust-mode.json`
(mode 0600; a missing, damaged or foreign file means strict).

| Mode | What it does |
| --- | --- |
| `strict` | Today's behaviour: any change to what the workspace runs asks again. |
| `source` | A change is accepted without asking when it came through the team's reviewed branch. gojo prints one line, for example `workspace update: + MCP server jira, + tool jf, ~ test for shop/api`, and records the new surface as `trustedBy: source`. |

`gojo trust --mode source` records the current content and switches the
workspace to source mode (a human decision; the agent guard denies it).
`gojo trust --mode strict` switches back and never records trust.
`gojo trust --show` names the mode.

Source mode accepts a changed entry only when all of these hold:

- the workspace is on a real Git checkout whose `origin` URL and team branch
  (`teamName` in `domain.json`, else the current branch) are the ones recorded
  when the mode was set;
- gojo fetches that branch now (a forced, non-interactive fetch, so a local
  `origin/<branch>` ref cannot stand in for it);
- every path behind a changed entry (`domain.json`, the workspace profile,
  local asset folders, catalogs inside the workspace) matches the fetched commit
  byte for byte, including untracked and ignored files and the executable bit;
  symlinks and submodules in those paths are never covered;
- nothing the entry depends on lives outside the workspace unpinned: a
  machine-local `home` profile, a Git profile or Git plugin that
  `domain.lock.json` does not pin to the same commit, or an unpinned MCP bundle;
- `domain.local.json` adds or changes nothing in that entry.

Otherwise the usual prompt appears (with a `note: source trust did not apply: ...`
line saying why), and without a terminal the command fails closed.
`gojo finish --apply` applies the same check before it compares test commands
with the trust record, so a pulled `test` change no longer stops it.

Source mode only moves the question to the branch: it is exactly as safe as the
review required to merge there. Protect that branch if you use it.

An older gojo reads a `trustedBy: source` row as malformed, treats the
workspace as untrusted and asks once; nothing else changes.
