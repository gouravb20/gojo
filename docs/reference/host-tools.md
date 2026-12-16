# Optional host tools

Orca and herdr, both optional. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

`gojo setup` does not run a general version check or
prompt to install Orca or herdr. Neither is required. If you want one later,
use `gojo orca install` or `gojo herdr install` on macOS; on Linux gojo prints
the herdr.dev and Orca release links instead of those macOS-only commands.
Gojo still runs checks explicitly declared by the active environment, such as
checking whether a VPN is connected.

## herdr spaces and tabs (optional)

If you use the [herdr](https://herdr.dev) terminal workspace manager, gojo can
lay out its spaces for you. Each declared repository gets one herdr space,
labelled `<group>/<repo>`, rooted at the main clone. Each task worktree opens as
a tab in that space, rooted at the worktree. Gojo still owns the worktrees, and
herdr only displays them.

```sh
gojo herdr install                               # optional: install herdr itself
gojo herdr sync                                  # one space per cloned repository; never focuses
gojo herdr open <group> <repo> [task]            # focus the space or an existing task tab
gojo worktree create <group> <repo> <task> --herdr   # create the worktree, then open its tab
```

Rules:

- **Explicit only.** Herdr runs only when you invoke these commands. `gojo
  herdr install` (or bare `gojo herdr`) installs it. Gojo never starts a herdr
  server and never runs commands, agents or keystrokes inside panes.
- **Gojo-owned objects only.** Gojo records the IDs of the spaces and tabs it
  created in `$GOJO_STATE_DIR/herdr/mapping.json` and checks them against a
  fresh snapshot each run. It never adopts a space or tab you made by hand, even
  if the label or directory matches.
- **Stale records are not changed.** If a recorded object no longer matches,
  gojo reports `needs-attention`, changes nothing and exits non-zero. Run again
  with `--recreate` to replace the record.
- **Session selection.** Inside a herdr pane, gojo targets that pane's
  session. Elsewhere it uses `HERDR_SESSION` or `HERDR_SOCKET_PATH` if set, and
  herdr's default session otherwise. If a named session or socket is missing,
  the command fails and never falls back to the default session.
- **`--herdr` checks first.** `worktree create --herdr` checks herdr before
  any Git change. If the tab then fails to open, the worktree is kept and gojo
  prints the `gojo herdr open` command to retry.
