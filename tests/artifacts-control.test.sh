#!/bin/bash
# Artifacts as a gateway feature of its own (plan 2.3): gojo artifacts up|down|status
# with and without a running gateway, the artifacts-only gateway (no MCP routes,
# no trust prompt, no credentials), runtime mount/unmount through
# POST /__control/artifacts without a restart, gojo mcp up keeping the mount,
# gojo mcp down stopping everything (and saying so), gojo artifacts open
# mounting on demand, and the control endpoint's own rules (Bearer only, even
# with client auth off; absolute real directories only).
# Temp HOME/state/config/secrets, an ephemeral loopback port, PATH shims for
# open/xdg-open (no browser), every gateway stopped by PID in the trap.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-artifacts-control.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-artifacts-control.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl missing; skipping"; exit 0; }
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
for opener in open xdg-open; do
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/opened.log"\nexit 0\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"
done
export PATH="$R/bin:$PATH"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token" GOJO_WORKSPACE="$R/ws"
PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT=$PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$PORT"
unset GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_PROFILE GOJO_MCP_ARTIFACTS
URL=http://127.0.0.1:$PORT
W=$GOJO_WORKSPACE; P="$W/.gojo/profiles/ac"; PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
FEATURES="$R/state/mcp/features.json"
DIRECT_PIDS=()
G() { node "$B/gojo.mjs" "$@"; }
gw_pid() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$PIDFILE" 2>/dev/null; }
# stop_pid PID: TERM, up to 5 s for it to go, then KILL (works for detached gateways too)
stop_pid() {
  local pid=$1 i
  kill "$pid" 2>/dev/null || return 0
  for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null
  return 0
}
# reap_rest: anything still running whose command line names this suite's temp dir
reap_rest() { local pid; r_ok || return 0; for pid in $(pgrep -f -- "$R/" 2>/dev/null); do [[ $pid != "$$" ]] && stop_pid "$pid"; done; return 0; }
cleanup() {
  local pid gw; gw=$(gw_pid)
  G mcp down > /dev/null 2>&1
  [[ -n $gw ]] && stop_pid "$gw"
  for pid in "${DIRECT_PIDS[@]+"${DIRECT_PIDS[@]}"}"; do kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; done
  reap_rest
  { r_ok && rm -rf "$R"; }
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too

mkdir -p "$P" "$W/artifacts/reports" "$HOME/.cursor"
printf '# weekly\n' > "$W/artifacts/reports/weekly.md"
printf '%s\n' '{"schemaVersion":1,"name":"ac","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}' > "$P/gojo.json"
printf '{"servers":{"echo":{"command":["%s","%s","echo-route"]}}}\n' "$(command -v python3)" "$SOURCE/tests/fixtures/fake_mcp_server.py" > "$P/mcp-catalog.json"
domain() { printf '{"schemaVersion":1,"profile":"ac","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":%s}}\n' "$1" > "$W/domain.json"; }
domain '[]'
git -C "$W" init -q

pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && sed "s/$(tok_re)/<TOKEN>/g" "$2" >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
tok() { cat "$GOJO_MCP_TOKEN_FILE" 2>/dev/null; }
tok_re() { local x; x=$(tok); printf '%s' "${x:-NO-TOKEN-YET}"; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
A() { code -H "Authorization: Bearer $(tok)" "$@"; }
health() { curl -s --max-time 10 -H "Authorization: Bearer $(tok)" "$URL/" | python3 -I -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }
no_token_in() { local x; x=$(tok); [[ -z $x ]] || ! grep -Fq "$x" "$@"; }
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
rpc() { curl -s --max-time 20 -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$INIT" "$URL$1"; }
cd "$R"

# 1. nothing running: status reports, down only records the choice
G artifacts status > "$R/s0.log" 2>&1; rc=$?
t 'artifacts status without a gateway exits 0 and says it is not running' "$R/s0.log" \
  eval "[[ $rc == 0 ]] && grep -qi 'not running\|stopped' '$R/s0.log' && grep -Fq 'artifacts' '$R/s0.log'"
t 'nothing listens before artifacts up' "" eval '! port_open'

# 2. artifacts up with no MCP selected and an UNTRUSTED workspace: artifacts-only gateway
G artifacts up < /dev/null > "$R/up1.log" 2>&1; rc=$?
t 'artifacts up starts a gateway without a trust prompt or credentials' "$R/up1.log" eval "[[ $rc == 0 ]] && port_open"
t 'artifacts up prints the URL and never the token' "$R/up1.log" eval "grep -Fq '$URL/artifacts/' '$R/up1.log' && no_token_in '$R/up1.log'"
t 'the preference is recorded as enabled' "$FEATURES" python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["artifacts"]=="enabled"' "$FEATURES"
t 'it is an artifacts-only gateway: zero MCP routes, artifacts mounted' "" \
  eval "[[ \$(health 'd[\"features\"][\"mcp_routes\"]') == 0 && \$(health 'd[\"servers\"]') == '[]' && \$(health 'd[\"artifacts\"]') == /artifacts ]]"
t 'the folder is served' "" eval "[[ \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 ]]"
t 'an address without the workspace name moves to the default workspace' "" \
  eval "[[ \$(curl -s -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' -H \"Authorization: Bearer \$(tok)\" '$URL/artifacts/reports/weekly.md') == '302 $URL/artifacts/ws/reports/weekly.md' ]]"
t 'no MCP route answers on an artifacts-only gateway' "" eval "[[ \$(A -X POST -H 'Content-Type: application/json' -d '$INIT' '$URL/mcp/echo') == 404 ]]"
PID1=$(gw_pid)
G artifacts status > "$R/s1.log" 2>&1; rc=$?
t 'artifacts status: running and mounted' "$R/s1.log" eval "[[ $rc == 0 ]] && grep -Fq '$URL/artifacts/' '$R/s1.log' && no_token_in '$R/s1.log'"
G artifacts up > "$R/up1b.log" 2>&1; rc=$?
t 'a second artifacts up keeps the same process' "$R/up1b.log" eval "[[ $rc == 0 && \$(gw_pid) == '$PID1' ]]"

# 3. artifacts down on an artifacts-only gateway stops it (nothing left to serve)
G artifacts down > "$R/down1.log" 2>&1; rc=$?
for _ in 1 2 3 4 5 6 7 8 9 10; do port_open || break; sleep 0.5; done
t 'artifacts down stops an artifacts-only gateway' "$R/down1.log" eval "[[ $rc == 0 ]] && ! port_open"
t 'the preference is recorded as disabled' "$FEATURES" python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["artifacts"]=="disabled"' "$FEATURES"
G artifacts status > "$R/s2.log" 2>&1; rc=$?
t 'artifacts status reports it off on this machine' "$R/s2.log" eval "[[ $rc == 0 ]] && grep -qi 'off\|disabled' '$R/s2.log'"
G artifacts down > "$R/down1b.log" 2>&1; rc=$?
t 'artifacts down with nothing running only records the preference' "$R/down1b.log" eval "[[ $rc == 0 ]] && ! port_open"

# 4. artifacts up, then gojo mcp up with a route: the full gateway keeps the mount
G artifacts up > "$R/up2.log" 2>&1
domain '["echo"]'
G trust --workspace "$W" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; exit 1; }
G mcp up < /dev/null > "$R/mcpup.log" 2>&1; rc=$?
t 'mcp up after artifacts up starts the full gateway' "$R/mcpup.log" \
  eval "[[ $rc == 0 && \$(health 'd[\"features\"][\"mcp_routes\"]') == 1 ]] && rpc /mcp/echo | grep -q echo-route"
t 'the full gateway still serves artifacts' "" eval "[[ \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 ]]"
PID2=$(gw_pid)

# 5. runtime unmount/mount, no restart: 200 -> 404 -> 200
G artifacts down > "$R/down2.log" 2>&1; rc=$?
t 'artifacts down unmounts at runtime (404) and keeps the MCP routes up' "$R/down2.log" \
  eval "[[ $rc == 0 && \$(A '$URL/artifacts/ws/reports/weekly.md') == 404 && \$(gw_pid) == '$PID2' ]] && rpc /mcp/echo | grep -q echo-route"
t 'health reports no mount' "" eval "[[ \$(health 'd[\"artifacts\"]') == None ]]"
G artifacts up > "$R/up3.log" 2>&1; rc=$?
t 'artifacts up mounts again without a restart (200, same pid)' "$R/up3.log" \
  eval "[[ $rc == 0 && \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 && \$(gw_pid) == '$PID2' ]]"
t 'no restart note when mounting at runtime' "$R/up3.log" eval "! grep -q 'gojo mcp restart' '$R/up3.log'"
G mcp status > "$R/mstatus.log" 2>&1
t 'mcp status shows the console line and no "restart applies it" for artifacts' "$R/mstatus.log" \
  eval "grep -qi 'console' '$R/mstatus.log' && ! grep -q 'restart applies it' '$R/mstatus.log' && no_token_in '$R/mstatus.log'"

# 5b. no choice on this machine, and this workspace has routes but no folder: mcp up
# leaves the running gateway serving the other workspace's artifacts
cp "$FEATURES" "$R/features.5b"; rm -f "$FEATURES"
mkdir -p "$R/other/artifacts"; printf '{"schemaVersion":1}\n' > "$R/other/domain.json"; printf 'o\n' > "$R/other/artifacts/o.md"
G workspaces add other "$R/other" > "$R/other.log" 2>&1
mv "$W/artifacts" "$R/artifacts.aside"
G mcp up < /dev/null >> "$R/other.log" 2>&1; rc=$?
t 'mcp up in a workspace without a folder keeps another workspace served (same pid)' "$R/other.log" \
  eval "[[ $rc == 0 && \$(A '$URL/artifacts/other/o.md') == 200 && \$(A '$URL/artifacts/ws/') == 404 && \$(gw_pid) == '$PID2' ]]"
mv "$R/artifacts.aside" "$W/artifacts"; cp "$R/features.5b" "$FEATURES"
G workspaces remove other > /dev/null 2>&1

# 6. artifacts open mounts on demand when the running gateway lacks the mount
curl -s -o /dev/null --max-time 10 -X POST -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -d '{"enabled":false}' "$URL/__control/artifacts"
t 'fixture: the mount was removed behind gojo'"'"'s back' "" eval "[[ \$(A '$URL/artifacts/') == 404 ]]"
rm -f "$R/opened.log"
G artifacts open > "$R/open.log" 2>&1; rc=$?
t 'artifacts open re-mounts at runtime and opens the browser once' "$R/open.log" \
  eval "[[ $rc == 0 && \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 && \$(wc -l < '$R/opened.log') -eq 1 ]]"
# S3b: the opener gets a one-time sign-in link (dest artifacts), never the gateway token
OPENED=$(head -1 "$R/opened.log" 2>/dev/null)
signin_link() {  # $URL/_console/login?code=<16-256 URL-safe characters>, nothing else
  local c=${OPENED#"$URL/_console/login?code="}
  [[ $OPENED == "$URL/_console/login?code=$c" && ${#c} -ge 16 && ${#c} -le 256 && -z $(printf '%s' "$c" | tr -d 'A-Za-z0-9_-') ]]
}
t 'the opener gets /_console/login?code=<one-time code>, never the token' "$R/opened.log" \
  eval "signin_link && no_token_in '$R/opened.log'"
t 'artifacts open prints no token and no sign-in code (only the browser gets it)' "$R/open.log" \
  eval "no_token_in '$R/open.log' && ! grep -Fq '${OPENED#*code=}' '$R/open.log' && grep -Fq '$URL/artifacts/' '$R/open.log' && [[ \$(gw_pid) == '$PID2' ]]"
curl -s -D "$R/aopen.h" -o "$R/aopen.html" --max-time 10 "$OPENED"
ASID=$(sed -n 's/^[Ss]et-[Cc]ookie: gojo_console=\([^;]*\).*/\1/p' "$R/aopen.h" | tr -d '\r' | head -1)
t 'the code signs the browser in and moves it on to the page of this workspace (no CSRF token: read only)' "$R/aopen.h" \
  eval "grep -q '^HTTP/1.1 200' '$R/aopen.h' && [[ -n '$ASID' ]] && grep -Fq '<meta http-equiv=\"refresh\" content=\"0;url=/artifacts/ws/\">' '$R/aopen.html' && ! grep -q 'csrf' '$R/aopen.html'"
t 'that session reads the artifacts; the code is single use' "" \
  eval "[[ \$(code -H 'Cookie: gojo_console=$ASID' '$URL/artifacts/ws/reports/weekly.md') == 200 && \$(code '$OPENED') != 200 ]]"

# 7. the control endpoint's own rules
CTL() { curl -s -o "$R/ctl.out" -w '%{http_code}' --max-time 10 -X POST -H 'Content-Type: application/json' "$@" "$URL/__control/artifacts"; }
mkdir -p "$R/real-dir" "$R/real-dir-target"; ln -s "$R/real-dir-target" "$R/link-dir"; printf x > "$R/a-file"
t '/__control/artifacts without credentials: 401' "" eval "[[ \$(CTL -d '{\"enabled\":false}') == 401 ]]"
t '/__control/artifacts with the artifacts cookie: 401 (Bearer only)' "" eval "[[ \$(CTL -H \"Cookie: gojo_artifacts=\$(tok)\" -d '{\"enabled\":false}') == 401 ]]"
t '/__control/artifacts with an Origin: 403' "" eval "[[ \$(CTL -H \"Authorization: Bearer \$(tok)\" -H 'Origin: $URL' -d '{\"enabled\":false}') == 403 ]]"
for dir in 'relative/dir' "$R/link-dir" '/' "$HOME" "$R/does-not-exist" "$R/a-file" ''; do
  t "/__control/artifacts refuses dir '$dir'" "$R/ctl.out" eval "[[ \$(CTL -H \"Authorization: Bearer \$(tok)\" -d '{\"enabled\":true,\"dir\":\"$dir\"}') == 400 ]]"
done
t '/__control/artifacts refuses a non-boolean enabled' "$R/ctl.out" eval "[[ \$(CTL -H \"Authorization: Bearer \$(tok)\" -d '{\"enabled\":\"yes\",\"dir\":\"$R/real-dir\"}') == 400 ]]"
t 'after the refusals the mount is unchanged' "" eval "[[ \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 ]]"
t 'a valid dir is mounted: {"artifacts":"/artifacts"}' "$R/ctl.out" \
  eval "[[ \$(CTL -H \"Authorization: Bearer \$(tok)\" -d '{\"enabled\":true,\"dir\":\"$R/real-dir\"}') == 200 ]] && grep -q '\"artifacts\": *\"/artifacts\"' '$R/ctl.out'"
t 'enabled:false answers {"artifacts":null}' "$R/ctl.out" \
  eval "[[ \$(CTL -H \"Authorization: Bearer \$(tok)\" -d '{\"enabled\":false}') == 200 ]] && grep -q '\"artifacts\": *null' '$R/ctl.out'"
G artifacts up > /dev/null 2>&1

# 8. mcp down stops the whole process and says so; the preference stays
cp "$FEATURES" "$R/features.before"
G mcp down > "$R/mcpdown.log" 2>&1; rc=$?
for _ in 1 2 3 4 5 6 7 8 9 10; do port_open || break; sleep 0.5; done
t 'mcp down stops the gateway' "$R/mcpdown.log" eval "[[ $rc == 0 ]] && ! port_open"
t 'mcp down says it also stops artifacts and the console' "$R/mcpdown.log" \
  eval "grep -qi 'artifacts' '$R/mcpdown.log' && grep -qi 'console' '$R/mcpdown.log'"
t 'mcp down leaves the artifacts preference alone' "" cmp -s "$FEATURES" "$R/features.before"

# 9. zero selected routes with artifacts enabled: mcp up keeps an artifacts-only gateway
domain '[]'
G mcp up < /dev/null > "$R/mcpup-zero.log" 2>&1; rc=$?
t 'mcp up with no MCP selected but artifacts enabled runs an artifacts-only gateway' "$R/mcpup-zero.log" \
  eval "[[ $rc == 0 ]] && port_open && [[ \$(health 'd[\"features\"][\"mcp_routes\"]') == 0 && \$(A '$URL/artifacts/ws/reports/weekly.md') == 200 ]]"
G mcp down > /dev/null 2>&1
G artifacts down > /dev/null 2>&1
G mcp up < /dev/null > "$R/mcpup-zero-off.log" 2>&1; rc=$?
t 'with artifacts disabled and no MCP selected, mcp up starts nothing (as before)' "$R/mcpup-zero-off.log" \
  eval "[[ $rc == 0 ]] && ! port_open && grep -Fq 'selects no MCP servers' '$R/mcpup-zero-off.log'"

# 10. engine flags directly: --no-mcp-routes needs no catalog; control needs the Bearer even with auth off
P2=$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
mkdir -p "$R/direct"
GOJO_MCP_REQUIRE_TOKEN=0 python3 -I "$B/mcp/engine.py" --serve --no-mcp-routes --port "$P2" --log-dir "$R/direct/log" \
  --token-file "$R/direct/token" --no-sync-clients --no-env-file --no-console > "$R/direct/out" 2>&1 &
DIRECT_PIDS+=($!)
for _ in $(seq 1 50); do curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$P2/" && break; sleep 0.2; done
t 'engine --no-mcp-routes starts without a catalog' "$R/direct/out" eval "[[ \$(code 'http://127.0.0.1:$P2/') == 200 ]]"
t '... and serves zero routes' "" eval "curl -s 'http://127.0.0.1:$P2/' | python3 -I -c 'import json,sys; d=json.load(sys.stdin); assert d[\"servers\"]==[] and d[\"features\"][\"mcp_routes\"]==0'"
t 'with client auth off /__control/artifacts still needs the Bearer' "" \
  eval "[[ \$(code -X POST -H 'Content-Type: application/json' -d '{\"enabled\":true,\"dir\":\"$R/real-dir\"}' 'http://127.0.0.1:$P2/__control/artifacts') == 401 ]]"
t '... and accepts it' "" \
  eval "[[ \$(code -X POST -H \"Authorization: Bearer \$(cat '$R/direct/token')\" -H 'Content-Type: application/json' -d '{\"enabled\":true,\"dir\":\"$R/real-dir\"}' 'http://127.0.0.1:$P2/__control/artifacts') == 200 ]]"

# 11. an older gateway (auth on, no features.console_login_bounce) could only take
# the raw token in a ?token= URL: artifacts open refuses and never calls the opener
cat > "$R/oldgw.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def do_GET(self):   # health and /session alike: no console_login_bounce feature
        body = json.dumps({"engine": "gojo-mcp", "auth_required": True, "artifacts": "/artifacts", "servers": [],
                           "features": {"console": True}}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_POST(self):
        self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers()
    def log_message(self, *a): pass
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
t 'fixture: nothing listens before the older-gateway stub' "" eval '! port_open'
python3 -I "$R/oldgw.py" "$PORT" > "$R/oldgw.out" 2>&1 &
DIRECT_PIDS+=($!)
for _ in $(seq 1 50); do curl -s -o /dev/null --max-time 2 "$URL/" && break; sleep 0.2; done
rm -f "$R/opened.log"
G artifacts open > "$R/open-old.out" 2> "$R/open-old.err"; rc=$?
cat "$R/open-old.out" "$R/open-old.err" > "$R/open-old.log"
t 'an older gateway: artifacts open exits 1 and says gojo mcp restart updates it' "$R/open-old.log" \
  eval "[[ $rc == 1 ]] && grep -Fq 'predates safe sign-in' '$R/open-old.log' && grep -Fq 'gojo mcp restart' '$R/open-old.log'"
t '... never calls the opener and prints no token (stdout or stderr)' "$R/open-old.log" \
  eval "[[ ! -e '$R/opened.log' ]] && [[ -n \$(tok) ]] && no_token_in '$R/open-old.out' '$R/open-old.err'"

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) artifacts-control checks failed"; exit 1; fi
echo "PASS: $pass artifacts-control tests"
