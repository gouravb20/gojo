#!/bin/bash
set -euo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
started=0
trap 'if [[ $started == 1 ]]; then G mcp down >/dev/null 2>&1; fi; rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle; mkdir -p "$B" "$R/home"
cp "$SOURCE"/{gojo.mjs,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
export HOME="$R/home" GOJO_WORKSPACE="$R/workspace" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
export GOJO_PROFILE=client-test GOJO_MCP_PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$GOJO_MCP_PORT" XDG_CONFIG_HOME="$HOME/.config"
unset GOJO_MCP_SYNC_CLIENTS
P="$GOJO_WORKSPACE/.gojo/profiles/$GOJO_PROFILE"
mkdir -p "$P" "$HOME/.cursor"
case $(uname -s) in
  Darwin) D="$HOME/Library/Application Support/Claude/claude_desktop_config.json" ;;
  *) D="$HOME/.config/Claude/claude_desktop_config.json" ;;
esac
C="$HOME/.cursor/mcp.json"; K="$GOJO_WORKSPACE/.mcp.json"
mkdir -p "$(dirname "$D")"
cat > "$P/gojo.json" <<'JSON'
{"schemaVersion":1,"name":"client-test","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}
JSON
cat > "$P/mcp-catalog.json" <<'JSON'
{"servers":{"selected":{"url":"http://example.invalid/mcp","requiredEnv":["TEST_SECRET"]},"extra":{"url":"http://example.invalid/mcp"},"disabled":{"profile":true}}}
JSON
printf '%s\n' '{"repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["selected"]}}' > "$GOJO_WORKSPACE/domain.json"
printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential"}' > "$GOJO_SECRETS_FILE"
printf '%s\n' '{"unrelated":true,"mcpServers":{"manual":{"url":"https://example.invalid/manual"}}}' > "$C"
git -C "$GOJO_WORKSPACE" init -q
G() { node "$B/gojo.mjs" "$@"; }
cd "$R"
G configure -y > "$R/setup.log" 2>&1 || { cat "$R/setup.log"; exit 1; }
python3 -I - "$K" "$C" "$D" <<'PY'
import json, os, sys
from pathlib import Path
code, cursor, desktop = [json.loads(Path(f).read_text()) for f in sys.argv[1:]]
base = os.environ['GOJO_MCP_GATEWAY']
assert code['mcpServers'] == {'selected': {'type': 'http', 'url': f'{base}/selected'}}
assert cursor['unrelated'] is True
assert cursor['mcpServers']['manual']['url'] == 'https://example.invalid/manual'
assert cursor['mcpServers']['selected'] == {'url': f'{base}/mcp/selected'}
assert desktop['mcpServers']['selected']['args'][-1] == f'{base}/mcp/selected'
assert 'mcp-remote@0.17.4' in desktop['mcpServers']['selected']['args']
assert all('extra' not in x['mcpServers'] and 'marker-not-a-real-credential' not in str(x) for x in (code, cursor, desktop))
PY
git -C "$GOJO_WORKSPACE" check-ignore -q .mcp.json
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
echo 'ok 1 - configure registers only declared routes, preserves unrelated settings, and does not launch the gateway'
G mcp clients > "$R/clients.log"
[[ $(grep -c '(0 added)' "$R/clients.log") == 3 ]]
echo 'ok 2 - explicit client sync is idempotent'
G add-mcp extra --no-start > "$R/add.log"
for f in "$C" "$K" "$D"; do grep -Fq '/extra' "$f"; done
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
echo 'ok 3 - add-mcp --no-start registers the route in all clients without launching'
started=1
G mcp up > "$R/up.log" 2>&1 || { cat "$R/up.log"; exit 1; }
# Simulate a new client config while the gateway stays running.
printf '%s\n' '{}' > "$C"
G mcp up > "$R/up-again.log" 2>&1 || { cat "$R/up-again.log"; exit 1; }
grep -Fq '(already up)' "$R/up-again.log"
grep -Fq '/mcp/selected' "$C"
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; exit 1; }
started=0
echo 'ok 4 - mcp up registers clients even when the fixture gateway is already running'
printf '%s\n' '{"preferences":{"orgRestrictions":{"off":["local_mcp"]}},"mcpServers":{}}' > "$D"
cp "$D" "$R/managed.json"
G mcp clients > "$R/managed.log"
grep -Fq 'organization policy disables local MCPs' "$R/managed.log"
cmp "$D" "$R/managed.json"
echo 'ok 5 - managed Desktop policy is reported and its config is untouched'
printf '%s\n' '{"mcpServers":{"selected":{"url":"https://example.invalid/manual"}}}' > "$C"
printf '%s\n' 'invalid JSON' > "$K"
if G mcp clients > "$R/conflict.log"; then echo 'expected partial failure' >&2; exit 1; fi
grep -Fq 'kept conflicting entries: selected' "$R/conflict.log"
grep -Fq 'https://example.invalid/manual' "$C"
grep -Fxq 'invalid JSON' "$K"
echo 'ok 6 - malformed files and conflicting entries are preserved and reported'
if GOJO_MCP_GATEWAY='http://user:do-not-print@localhost:31987' G mcp clients > "$R/url.log" 2>&1; then echo 'expected URL rejection' >&2; exit 1; fi
grep -Fq 'loopback HTTP gateway URL' "$R/url.log"
! grep -Fq 'do-not-print' "$R/url.log"
GOJO_MCP_SYNC_CLIENTS=0 G mcp clients > "$R/skip.log"
grep -Fq 'not synced' "$R/skip.log"
echo 'ok 7 - unsafe URLs are rejected without echoing credentials; opt-out is honored'
git -C "$GOJO_WORKSPACE" add -f .mcp.json
if G mcp clients > "$R/tracked.log" 2>&1; then echo 'expected tracked config warning' >&2; exit 1; fi
grep -Fq 'tracked .mcp.json left untouched' "$R/tracked.log"
grep -Fxq 'invalid JSON' "$K"
echo 'ok 8 - tracked Claude Code config is not edited'
printf '%s\n' 'PASS: 8 MCP client tests'
