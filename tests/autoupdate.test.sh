#!/bin/bash
# gojo autoupdate on|off|status|run: the system scheduler entry (launchd on
# macOS, a systemd user timer on Linux) is written and removed, and the job
# fast-forwards every registered workspace that follows origin. launchctl and
# systemctl are stubs that log their arguments; nothing is really scheduled.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-autoupdate.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-autoupdate.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home" "$R/bin"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GOJO_CONFIG_HOME="$R/home/.config/gojo" XDG_CONFIG_HOME="$R/home/.config"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_FOLLOW GOJO_AUTO_UPDATE_MINUTES GIT_SSH GIT_SSH_COMMAND
for tool in launchctl systemctl; do
  printf '#!/bin/sh\nprintf "%%s %%s\\n" "${0##*/}" "$*" >> "%s/calls.log"\nexit 0\n' "$R" > "$R/bin/$tool"
  chmod +x "$R/bin/$tool"
done
export PATH="$R/bin:$PATH"

G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }
OS=$(uname -s)
PLIST=$HOME/Library/LaunchAgents/com.gojo.autoupdate.plist
TIMER=$XDG_CONFIG_HOME/systemd/user/gojo-autoupdate.timer
SERVICE=$XDG_CONFIG_HOME/systemd/user/gojo-autoupdate.service
present() { if [ "$OS" = Darwin ]; then [ -f "$PLIST" ]; else [ -f "$TIMER" ]; fi; }

G autoupdate status > "$R/s0.log" 2>&1 && grep -Fq 'autoupdate: off' "$R/s0.log" && ok 'status says off before anything is installed' || { cat "$R/s0.log"; fail 'status off'; }

G autoupdate on > "$R/on.log" 2>&1 || { cat "$R/on.log"; fail 'autoupdate on'; }
present && ok 'autoupdate on writes the scheduler entry' || { cat "$R/on.log"; fail 'no scheduler file'; }
if [ "$OS" = Darwin ]; then
  grep -Fq '<integer>1800</integer>' "$PLIST" && grep -Fq '<string>autoupdate</string>' "$PLIST" && grep -Fq '<string>run</string>' "$PLIST" && ok 'the launchd agent runs "gojo autoupdate run" every 30 minutes' || { cat "$PLIST"; fail 'plist content'; }
  { ! command -v plutil >/dev/null || plutil -lint "$PLIST" >/dev/null; } && ok 'the plist is valid' || fail 'plist invalid'
  grep -Fq "bootstrap gui/" "$R/calls.log" && ok 'launchctl bootstrap loads it' || { cat "$R/calls.log"; fail 'launchctl call'; }
else
  grep -Fq 'OnUnitActiveSec=30min' "$TIMER" && grep -Fq 'autoupdate run' "$SERVICE" && ok 'the systemd timer runs "gojo autoupdate run" every 30 minutes' || { cat "$TIMER" "$SERVICE"; fail 'unit content'; }
  grep -Fq 'enable --now gojo-autoupdate.timer' "$R/calls.log" && ok 'systemctl --user enables the timer' || { cat "$R/calls.log"; fail 'systemctl call'; }
fi
grep -Fq "$SOURCE/gojo.mjs" "${PLIST}" "$SERVICE" 2>/dev/null && ok 'the job points at this gojo.mjs by absolute path' || fail 'script path'
G autoupdate on --minutes 60 > "$R/on60.log" 2>&1 || { cat "$R/on60.log"; fail 'on --minutes 60'; }
{ [ "$OS" = Darwin ] && grep -Fq '<integer>3600</integer>' "$PLIST"; } || { [ "$OS" != Darwin ] && grep -Fq 'OnUnitActiveSec=60min' "$TIMER"; } && ok '--minutes changes the interval' || fail 'minutes'
G autoupdate on --minutes 2 > "$R/bad.log" 2>&1 && fail '--minutes 2 accepted'; grep -Fq 'whole number from 5 to 1440' "$R/bad.log" && ok 'an interval under 5 minutes is refused' || fail 'minutes bound'
G autoupdate status > "$R/s1.log" 2>&1; grep -Fq 'autoupdate: on' "$R/s1.log" && ok 'status says on' || { cat "$R/s1.log"; fail 'status on'; }

# The job updates every registered workspace that follows origin.
for name in a; do
  seed="$R/seed-$name"; git init -qb main "$seed"; echo "$name" > "$seed/README.md"; git -C "$seed" add . && git -C "$seed" commit -qm init
  git clone -q --bare "$seed" "$R/$name.git"
done
W=$R/ws
mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[{\"path\":\"repos/g/a\",\"repo\":\"$R/a.git\",\"ref\":\"main\"}]}}" > "$W/domain.json"
git -C "$W" init -qb main
G workspaces add ws "$W" >/dev/null 2>&1 || fail 'register the workspace'
G sync --workspace "$W" --update-lock --no-plugins --no-mcp --no-agents > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'first sync'; }
tmp="$R/push"; git clone -q -b main "$R/a.git" "$tmp" && echo more >> "$tmp/README.md" && git -C "$tmp" commit -qam more && git -C "$tmp" push -q origin main
[ "$(sha "$W/repos/g/a")" != "$(sha "$R/a.git" main)" ] || fail 'fixture did not advance'
G autoupdate run > "$R/run.log" 2>&1 || { cat "$R/run.log"; fail 'autoupdate run'; }
[ "$(sha "$W/repos/g/a")" = "$(sha "$R/a.git" main)" ] && ok 'autoupdate run fast-forwards a registered following workspace' || { cat "$R/run.log"; fail 'run did not update'; }
G autoupdate status > "$R/s2.log" 2>&1; grep -Fq 'ws: main clones: 1 current' "$R/s2.log" && ok 'status lists each following workspace' || { cat "$R/s2.log"; fail 'status workspace line'; }

G autoupdate off > "$R/off.log" 2>&1 || { cat "$R/off.log"; fail 'autoupdate off'; }
! present && ok 'autoupdate off removes the scheduler entry' || fail 'entry remains'
if [ "$OS" = Darwin ]; then grep -Fq 'bootout gui/' "$R/calls.log"; else grep -Fq 'disable --now gojo-autoupdate.timer' "$R/calls.log"; fi && ok 'and unloads it from the scheduler' || { cat "$R/calls.log"; fail 'unload'; }
G autoupdate off > "$R/off2.log" 2>&1; grep -Fq 'was not on' "$R/off2.log" && ok 'turning it off twice is harmless' || fail 'second off'

node --input-type=module -e '
import { decideBash } from "'"$SOURCE"'/src/agent.mjs";
const denied = (c) => Boolean(decideBash({ command: c, cwd: process.argv[1], secrets: "" })?.deny);
if (!denied("gojo autoupdate on") || !denied("node /x/gojo.mjs autoupdate on --minutes 10") || denied("gojo autoupdate status") || denied("gojo autoupdate off")) process.exit(1);
' "$W" && ok 'the agent guard denies autoupdate on but not status or off' || fail 'agent guard'

echo "all $pass checks passed"
