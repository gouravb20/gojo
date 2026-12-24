#!/bin/sh
# gojo plugin hook launcher: Claude Code runs `sh <this file> <event>` for each
# plugin hook (scripts/build-plugin.mjs copies it to plugins/gojo/hooks/).
#
# Claude Code started from the Dock or a desktop launcher often has a minimal
# PATH (/usr/bin:/bin:...), so a bare `gojo hook <event>` cannot start, and the
# fail-closed PreToolUse hook would then block every tool in every session.
# This launcher finds gojo (and the node it needs) in the usual install
# locations as well. When gojo still cannot be found it blocks guarded tools
# only inside a gojo workspace and stays out of the way everywhere else.
event=${1:-}

runnable() { # runnable FILE: an executable gojo, with a node next to it or on PATH
  [ -n "$1" ] && [ -f "$1" ] && [ -x "$1" ] || return 1
  bin_dir=$(dirname "$1")
  PATH="$bin_dir:$PATH" command -v node >/dev/null 2>&1
}

gojo_bin=
if [ -n "${GOJO_BIN:-}" ] && runnable "$GOJO_BIN"; then
  gojo_bin=$GOJO_BIN
elif found=$(command -v gojo 2>/dev/null) && runnable "$found"; then
  gojo_bin=$found
else
  # GOJO_HOOK_SEARCH (colon-separated directories) replaces the default list.
  home=${HOME:-/nonexistent}
  search=${GOJO_HOOK_SEARCH-/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:$home/.npm-global/bin:$home/.local/bin:$home/.volta/bin:$home/bin}
  old_ifs=$IFS; IFS=:
  for dir in $search; do
    if runnable "$dir/gojo"; then gojo_bin=$dir/gojo; break; fi
  done
  IFS=$old_ifs
fi

if [ -n "$gojo_bin" ]; then
  PATH="$(dirname "$gojo_bin"):$PATH"
  export PATH
  # A gojo older than this plugin does not know this event: no list, but no error either.
  [ "$event" = subagent-start ] && { "$gojo_bin" hook "$event" 2>/dev/null; exit 0; }
  exec "$gojo_bin" hook "$event"
fi

# gojo cannot run. Is this session inside a gojo workspace (a directory, or a
# parent of one, whose domain.json has a numeric schemaVersion)?
in_workspace() {
  [ -n "${GOJO_WORKSPACE:-}" ] && return 0
  for start in "${CLAUDE_PROJECT_DIR:-}" "$PWD"; do
    [ -n "$start" ] || continue
    dir=$start
    while :; do
      if [ -f "$dir/domain.json" ] && grep -Eq '"schemaVersion"[[:space:]]*:[[:space:]]*[0-9]' "$dir/domain.json" 2>/dev/null; then
        return 0
      fi
      parent=$(dirname "$dir")
      [ "$parent" = "$dir" ] && break
      dir=$parent
    done
  done
  return 1
}

cat >/dev/null 2>&1
in_workspace || exit 0
reason='the gojo CLI (with node) is not on the PATH Claude Code started with, so the gojo guard cannot run in this gojo workspace. Install gojo (brew install gouravb20/tap/gojo or npm i -g @gouravb20/gojo), set GOJO_BIN to its path in Claude Code settings env, or start Claude Code from a terminal where gojo --version works.'
case "$event" in
  pre-tool-use) printf 'gojo guard: tool blocked: %s\n' "$reason" >&2; exit 2 ;;
  session-start) printf 'gojo: %s Until then file and shell tools are blocked here.\n' "$reason"; exit 0 ;;
  *) exit 0 ;;
esac
