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
  fetches someone else's content, always asks.
- `gojo add-mcp <name>` requires the workspace to be trusted already, then
  records the route you named, so `VAR=... gojo add-mcp <name> --no-start` works
  without a prompt.
- On the first run after upgrading, workspaces already registered on this
  machine are trusted as they are. Anything added later needs a review.
