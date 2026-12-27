#!/bin/bash
# Every registered workspace's artifacts are served at /artifacts/<workspace>/ by the
# one gateway, whichever workspace is active or started it: the index page, switching,
# registering and forgetting without a restart, workspaces without a folder, a
# symlinked, deleted or whole-workspace folder that must not affect the others, old
# addresses, the sign-in destination, and a running gateway from before this.
# Temp HOME/state/config/secrets, an ephemeral loopback port, PATH shims for
# open/xdg-open (no browser), every gateway stopped by PID in the trap.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-artifacts-ws.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-artifacts-ws.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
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
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT=$PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$PORT"
unset GOJO_WORKSPACE GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_PROFILE GOJO_MCP_ARTIFACTS
URL=http://127.0.0.1:$PORT
PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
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
cd "$R"


# three workspaces with a folder of their own (one renamed), one without a folder
mkws() { mkdir -p "$R/w/$1"; printf '{"schemaVersion":1,"repositories":{"submodules":false}%s}\n' "${2:-}" > "$R/w/$1/domain.json"; git -C "$R/w/$1" init -q; }
mkws shop; mkdir -p "$R/w/shop/artifacts/reports"; printf 'shop weekly\n' > "$R/w/shop/artifacts/reports/weekly.md"
mkws docs ',"artifacts":{"path":"out/pages"}'; mkdir -p "$R/w/docs/out/pages"; printf '<h1>docs front</h1>\n' > "$R/w/docs/out/pages/index.html"; printf 'a b\n' > "$R/w/docs/out/pages/a b.md"
mkws bare
mkws late; mkdir -p "$R/w/late/artifacts"; printf 'late\n' > "$R/w/late/artifacts/late.md"
body() { curl -s --max-time 10 -H "Authorization: Bearer $(tok)" "$@"; }
where() { curl -s -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' -H "Authorization: Bearer $(tok)" "$1"; }
in_ws() { local ws=$1; shift; G "$@" --workspace "$R/w/$ws"; }
MAP="$R/state/mcp/artifacts.json"

G workspaces add shop "$R/w/shop" > "$R/add.log" 2>&1 && G workspaces add docs "$R/w/docs" >> "$R/add.log" 2>&1 && G workspaces add bare "$R/w/bare" >> "$R/add.log" 2>&1
G workspaces use shop >> "$R/add.log" 2>&1
t 'registering workspaces before any gateway writes no map' "$R/add.log" eval "[[ ! -e '$MAP' ]]"

# 1. started from one workspace, all are served
G artifacts up < /dev/null > "$R/up.log" 2>&1; rc=$?
PID1=$(gw_pid)
t 'artifacts up names every workspace with a folder, and not the one without' "$R/up.log" \
  eval "[[ $rc == 0 ]] && grep -Fq '$URL/artifacts/shop/' '$R/up.log' && grep -Fq '$URL/artifacts/docs/' '$R/up.log' && ! grep -Fq 'artifacts/bare' '$R/up.log'"
t 'both workspaces are served' "" eval "[[ \$(body '$URL/artifacts/shop/reports/weekly.md') == 'shop weekly' && \$(body '$URL/artifacts/docs/') == '<h1>docs front</h1>' ]]"
body "$URL/artifacts/" > "$R/index.html"
t '/artifacts/ lists the workspaces with a folder' "$R/index.html" \
  eval "grep -Fq 'href=\"shop/\"' '$R/index.html' && grep -Fq 'href=\"docs/\"' '$R/index.html' && ! grep -q 'bare' '$R/index.html' && ! grep -Fq '$R' '$R/index.html'"
t 'health names the served workspaces' "" eval "[[ \$(health '\",\".join(d[\"artifacts_workspaces\"])') == docs,shop ]]"
t 'the map is private to the user' "" python3 -I -c 'import os,sys; sys.exit(os.stat(sys.argv[1]).st_mode & 0o077)' "$MAP"

# 2. switching the active workspace changes nothing
G workspaces use docs > "$R/use.log" 2>&1
t 'after switching workspaces both are still served by the same process' "$R/use.log" \
  eval "[[ \$(A '$URL/artifacts/shop/reports/weekly.md') == 200 && \$(A '$URL/artifacts/docs/') == 200 && \$(gw_pid) == '$PID1' ]]"
t 'an address without a name goes to the default workspace' "" eval "[[ \$(where '$URL/artifacts/a%20b.md') == '302 $URL/artifacts/docs/a%20b.md' && \$(A '$URL/artifacts/docs/a%20b.md') == 200 ]]"
t 'and is 404 when the default workspace does not have it' "" eval "[[ \$(A '$URL/artifacts/reports/weekly.md') == 404 ]]"
G workspaces use shop > "$R/use.log" 2>&1
t 'the default follows gojo workspaces use' "" eval "[[ \$(where '$URL/artifacts/reports') == '302 $URL/artifacts/shop/reports/' ]]"
t 'url prints the page of the workspace it runs in' "" eval "[[ \$(in_ws docs artifacts url 2>&1) == *'$URL/artifacts/docs/'* && \$(in_ws shop artifacts url 2>&1) == *'$URL/artifacts/shop/'* ]]"

# 3. a workspace without a folder never takes the others down
in_ws bare artifacts up < /dev/null > "$R/bare-up.log" 2>&1; rc1=$?
in_ws bare mcp up < /dev/null > "$R/bare-mcp.log" 2>&1; rc2=$?
cat "$R/bare-mcp.log" >> "$R/bare-up.log"
t 'artifacts up and mcp up from a workspace without a folder keep the others served' "$R/bare-up.log" \
  eval "[[ $rc1 == 0 && $rc2 == 0 && \$(A '$URL/artifacts/shop/reports/weekly.md') == 200 && \$(A '$URL/artifacts/docs/') == 200 && \$(gw_pid) == '$PID1' ]]"
t 'its own page is 404 until it has a folder, then served without any command' "" \
  eval "[[ \$(A '$URL/artifacts/bare/') == 404 ]] && mkdir '$R/w/bare/artifacts' && [[ \$(A '$URL/artifacts/bare/') == 200 ]]"
rmdir "$R/w/bare/artifacts"

# 4. registering and forgetting need no restart
t 'an unregistered workspace is not served' "" eval "[[ \$(A '$URL/artifacts/late/late.md') == 404 ]]"
G workspaces add late "$R/w/late" > "$R/late.log" 2>&1
t 'a newly registered workspace is served by the same process' "$R/late.log" eval "[[ \$(A '$URL/artifacts/late/late.md') == 200 && \$(gw_pid) == '$PID1' ]]"
G workspaces remove late > "$R/late.log" 2>&1
t 'a forgotten workspace is not served any more' "$R/late.log" eval "[[ \$(A '$URL/artifacts/late/late.md') == 404 && \$(A '$URL/artifacts/shop/reports/weekly.md') == 200 ]]"

# ... also when gojo new or gojo clone registers it, without starting or syncing MCP
G new fresh --path "$R/w/fresh" --no-mcp --no-plugins < /dev/null > "$R/new.log" 2>&1; rc=$?
mkdir -p "$R/w/fresh/artifacts"; printf 'fresh\n' > "$R/w/fresh/artifacts/fresh.md"
t 'gojo new: the workspace is served by the same process' "$R/new.log" eval "[[ $rc == 0 && \$(A '$URL/artifacts/fresh/fresh.md') == 200 && \$(gw_pid) == '$PID1' ]]"
mkws origin; mkdir -p "$R/w/origin/pages"; printf 'cloned\n' > "$R/w/origin/pages/c.md"; printf '{"schemaVersion":1,"profile":"base","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":[]},"artifacts":{"path":"pages"}}\n' > "$R/w/origin/domain.json"
git -C "$R/w/origin" add domain.json pages; git -C "$R/w/origin" -c user.name=t -c user.email=t@example.invalid commit -qm init
G clone "$R/w/origin" "$R/w/cloned" --no-setup < /dev/null > "$R/clone.log" 2>&1; rc=$?
t 'gojo clone: the workspace is served by the same process' "$R/clone.log" eval "[[ $rc == 0 && \$(A '$URL/artifacts/cloned/c.md') == 200 && \$(gw_pid) == '$PID1' ]]"
G workspaces use shop > /dev/null 2>&1

# 5. a bad folder affects only its own workspace
mv "$R/w/docs/out/pages" "$R/w/docs/out/real"; ln -s "$R/w/docs/out/real" "$R/w/docs/out/pages"
t 'a symlinked folder is refused, the others stay' "" eval "[[ \$(A '$URL/artifacts/docs/') == 404 && \$(A '$URL/artifacts/shop/') == 200 ]] && ! body '$URL/artifacts/' | grep -q docs"
rm "$R/w/docs/out/pages"
t 'a deleted folder is 404, the others stay' "" eval "[[ \$(A '$URL/artifacts/docs/') == 404 && \$(A '$URL/artifacts/shop/') == 200 ]]"
mv "$R/w/docs/out/real" "$R/w/docs/out/pages"
mkws whole ',"artifacts":{"path":"."}'; printf 'x\n' > "$R/w/whole/notes.md"
G workspaces add whole "$R/w/whole" > /dev/null 2>&1
t 'artifacts.path "." never serves a whole workspace' "$MAP" eval "[[ \$(A '$URL/artifacts/whole/notes.md') == 404 && \$(A '$URL/artifacts/whole/domain.json') == 404 ]] && ! grep -q whole '$MAP'"
mkws broken; G workspaces add broken "$R/w/broken" > /dev/null 2>&1; printf '{' > "$R/w/broken/domain.json"
G artifacts up < /dev/null > "$R/broken.log" 2>&1; rc=$?
t 'a workspace with a broken domain.json is left out quietly' "$R/broken.log" eval "[[ $rc == 0 && \$(A '$URL/artifacts/shop/') == 200 && \$(gw_pid) == '$PID1' ]] && ! grep -qi 'invalid JSON' '$R/broken.log'"

# 6. nothing leaves a folder, and every answer is sandboxed
for p in 'shop/../docs/' 'shop/%2e%2e/%2e%2e/domain.json' '%2e%2e/shop/' 'shop/..%2f..%2fdomain.json' '.git/' 'shop/.hidden'; do
  t "refused: /artifacts/$p" "" eval "[[ \$(A --path-as-is '$URL/artifacts/$p') == 404 ]]"
done
for p in '' 'shop/' 'shop' 'reports/' 'nothing/here' 'shop/nothing'; do
  curl -s -D "$R/h.txt" -o /dev/null --max-time 10 -H "Authorization: Bearer $(tok)" "$URL/artifacts/$p"
  t "sandboxed with nosniff: /artifacts/$p" "$R/h.txt" eval "[[ \$(grep -ci '^content-security-policy: sandbox ' '$R/h.txt') == 1 ]] && grep -qi '^x-content-type-options: nosniff' '$R/h.txt'"
done
t 'the workspace pages need a sign-in' "" eval "[[ \$(code '$URL/artifacts/') == 401 && \$(code '$URL/artifacts/shop/') == 401 && \$(code '$URL/artifacts/no-such/') == 401 ]]"
t 'the log names no workspace path that was asked for' "$R/state/mcp/logs/custom-mcps.log" eval "! grep -q 'GET /artifacts/shop' '$R/state/mcp/logs/custom-mcps.log'"

# 7. artifacts open signs in to the page of its own workspace
rm -f "$R/opened.log"; in_ws docs artifacts open > "$R/open.log" 2>&1; rc=$?
curl -s -o "$R/open.html" --max-time 10 "$(head -1 "$R/opened.log" 2>/dev/null)"
t 'artifacts open lands on the page of the workspace it runs in' "$R/open.log" eval "[[ $rc == 0 ]] && grep -Fq 'content=\"0;url=/artifacts/docs/\"' '$R/open.html' && no_token_in '$R/open.log'"
rm -f "$R/opened.log"; in_ws bare artifacts open > "$R/open.log" 2>&1; rc=$?
curl -s -o "$R/open.html" --max-time 10 "$(head -1 "$R/opened.log" 2>/dev/null)"
t 'without a folder it opens the list and says so' "$R/open.log" eval "[[ $rc == 0 ]] && grep -Fq 'content=\"0;url=/artifacts/\"' '$R/open.html' && grep -q 'has no artifacts folder' '$R/open.log'"
LOGIN() { curl -s -o "$R/login.out" -w '%{http_code}' --max-time 10 -X POST -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -d "$1" "$URL/__control/console-login"; }
t 'a sign-in names only a known workspace, never a path' "$R/login.out" \
  eval "[[ \$(LOGIN '{\"dest\":\"artifacts\",\"workspace\":\"//evil.example\"}') == 404 && \$(LOGIN '{\"dest\":\"artifacts\",\"workspace\":7}') == 400 && \$(LOGIN '{\"dest\":\"console\",\"workspace\":\"shop\"}') == 400 ]]"

# 8. the control endpoint's map: a real, valid file only; a damaged one keeps the last good content
CTL() { curl -s -o "$R/ctl.out" -w '%{http_code}' --max-time 10 -X POST -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -d "$1" "$URL/__control/artifacts"; }
ln -s "$MAP" "$R/link.json"; printf '[]' > "$R/bad.json"
for m in "$R/link.json" "$R/bad.json" "$R/none.json" 'relative.json' "$R/w" ''; do
  t "/__control/artifacts refuses map '${m##*/}'" "$R/ctl.out" eval "[[ \$(CTL '{\"enabled\":true,\"map\":\"$m\"}') == 400 ]]"
done
t '/__control/artifacts refuses a folder and a map together' "$R/ctl.out" eval "[[ \$(CTL '{\"enabled\":true,\"map\":\"$MAP\",\"dir\":\"$R/w/shop/artifacts\"}') == 400 ]]"
cp "$MAP" "$R/map.good"; printf '{"workspaces":' > "$MAP"
t 'a damaged map keeps the last good one' "" eval "[[ \$(A '$URL/artifacts/shop/') == 200 ]]"
printf '{"default":"nope","workspaces":[{"name":"../x","dir":"/etc"},{"name":"rel","dir":"etc"},{"name":"home","dir":"%s"},{"name":"root","dir":"/"},7,{"name":"shop","dir":"%s"}]}' "$HOME" "$R/w/shop/artifacts" > "$MAP"
t 'bad rows, the home folder and / are left out, good rows stay' "$MAP" eval "[[ \$(health '\",\".join(d[\"artifacts_workspaces\"])') == shop && \$(A '$URL/artifacts/home/') == 404 && \$(A '$URL/artifacts/root/etc/hosts') == 404 ]]"
cp "$R/map.good" "$MAP"

# 9. an unregistered workspace (GOJO_WORKSPACE) is served too, and survives a registry change
mkws solo; mkdir -p "$R/w/solo/artifacts"; printf 'solo\n' > "$R/w/solo/artifacts/solo.md"
GOJO_WORKSPACE="$R/w/solo" G artifacts up < /dev/null > "$R/solo.log" 2>&1
G workspaces add late "$R/w/late" >> "$R/solo.log" 2>&1
t 'the current workspace is served even when it is not registered' "$R/solo.log" eval "[[ \$(A '$URL/artifacts/solo/solo.md') == 200 && \$(A '$URL/artifacts/late/late.md') == 200 && \$(A '$URL/artifacts/shop/') == 200 ]]"

# 10. down and up apply to all of them
G artifacts down > "$R/down.log" 2>&1
for _ in 1 2 3 4 5 6 7 8 9 10; do port_open || break; sleep 0.5; done
t 'artifacts down stops serving every workspace' "$R/down.log" eval '! port_open'

# 11. a gateway from before this is still running: it takes one folder and gets no new addresses
cat > "$R/oldgw.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def reply(self, doc):
        body = json.dumps(doc).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        self.reply({"engine": "gojo-mcp", "auth_required": True, "artifacts": "/artifacts", "servers": ["x"],
                    "features": {"console": True, "console_login_bounce": True, "mcp_routes": 1}})
    def do_POST(self):
        text = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        open(sys.argv[2], "a").write(self.path + " " + text + "\n")
        self.reply({"code": "A" * 22} if self.path.endswith("console-login") else {"artifacts": "/artifacts"})
    def log_message(self, *a): pass
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
python3 -I "$R/oldgw.py" "$PORT" "$R/old.posts" > "$R/oldgw.out" 2>&1 &
DIRECT_PIDS+=($!)
for _ in $(seq 1 50); do curl -s -o /dev/null --max-time 2 "$URL/" && break; sleep 0.2; done
in_ws docs artifacts url > "$R/old-url.log" 2>&1
t 'an older gateway: url prints the address that works and what adds the rest' "$R/old-url.log" \
  eval "grep -Fq '$URL/artifacts/' '$R/old-url.log' && ! grep -Fq 'artifacts/docs' '$R/old-url.log' && grep -q 'gojo mcp restart' '$R/old-url.log'"
in_ws docs artifacts open > "$R/old-open.log" 2>&1; rc=$?
t 'an older gateway: open asks for no workspace page' "$R/old.posts" eval "[[ $rc == 0 ]] && grep -Fq 'console-login {\"dest\":\"artifacts\"}' '$R/old.posts'"
in_ws docs artifacts up > "$R/old-up.log" 2>&1
t 'an older gateway: up mounts the one folder and says what adds the rest' "$R/old-up.log" \
  eval "grep -Fq '\"dir\":' '$R/old.posts' && ! grep -Fq '\"map\"' '$R/old.posts' && grep -q 'gojo mcp restart' '$R/old-up.log'"

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) artifacts-workspaces checks failed"; exit 1; fi
echo "PASS: $pass artifacts-workspaces tests"
