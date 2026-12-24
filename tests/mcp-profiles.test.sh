#!/bin/bash
# 0.39.0, gojo level: MCP servers at /profile/<profile>/mcp/<name>.
# Two workspaces on profiles pa and pb with identical catalogs and selections share
# one gateway port and the machine-wide clients: gojo mcp up in B restarts A's
# gateway (the profile is part of the fingerprint) and moves Cursor, Claude Desktop
# and Codex to /profile/pb/...; A's URLs then get the fixed 409 text. Before that,
# B's clients --status does not count A's entries as registered, gojo mcp status
# names the profile being served, and gojo doctor flags the other profile's entries.
# A profile name over 64 characters keeps every client at /mcp/<name>.
# Temp HOME/state/config/secrets/CLAUDE_CONFIG_DIR/CODEX_HOME, an ephemeral port
# (never 3100), stdio fake MCP servers, no network.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-mcp-profiles.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit and used as a pgrep pattern, so it must be this run's own
# fresh temp directory, never the checkout or the directory the suite started in.
R_START_PWD=$PWD
r_ok() {
  [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-mcp-profiles.?????? \
     && $R != / && $R != "$R_START_PWD" && $R != "$SOURCE" && $SOURCE != "$R"/* && $R_START_PWD != "$R"/* ]]
}
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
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
  [[ -n ${WA:-} && -d ${B:-/nonexistent} ]] && GOJO_WORKSPACE=$WA node "$B/gojo.mjs" mcp down > /dev/null 2>&1
  reap_rest
  if [[ -n ${GOJO_TEST_KEEP:-} ]]; then echo "kept $R" >&2; else { r_ok && rm -rf "$R"; }; fi
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too

B=$R/bundle; mkdir -p "$B" "$R/home"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
cp "$SOURCE/tests/fixtures/fake_mcp_server.py" "$R/fake_mcp_server.py"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
GOJO_MCP_PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$GOJO_MCP_PORT"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE \
  GOJO_MCP_CLAUDE_CODE_URLS GOJO_MCP_CONSOLE GOJO_MCP_BUNDLE_PATH
BASE=$GOJO_MCP_GATEWAY
PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
mkdir -p "$HOME/.cursor" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"
case $(uname -s) in
  Darwin) D="$HOME/Library/Application Support/Claude/claude_desktop_config.json" ;;
  *) D="$XDG_CONFIG_HOME/Claude/claude_desktop_config.json" ;;
esac
mkdir -p "$(dirname "$D")"
C="$HOME/.cursor/mcp.json"; X="$CODEX_HOME/config.toml"
printf '%s\n' '{"mcpServers":{}}' > "$D"
printf '# keep this comment\nmodel = "keep-model"\n' > "$X"
HAVE_TOML=0; python3 -I -c 'import tomllib' 2>/dev/null && HAVE_TOML=1
LONG=$(printf 'l%.0s' $(seq 1 65)); EDGE=$(printf 'e%.0s' $(seq 1 64))
# mkws DIR PROFILE: a workspace whose profile serves the same two stdio routes
mkws() {
  local w=$1 p=$2
  mkdir -p "$w/.gojo/profiles/$p"
  printf '{"schemaVersion":1,"name":"%s","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}\n' "$p" > "$w/.gojo/profiles/$p/gojo.json"
  printf '{"servers":{"alpha":{"command":["python3","%s","alpha-fake"]},"beta":{"command":["python3","%s","beta-fake"]}}}\n' \
    "$R/fake_mcp_server.py" "$R/fake_mcp_server.py" > "$w/.gojo/profiles/$p/mcp-catalog.json"
  printf '{"schemaVersion":1,"profile":"%s","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["alpha","beta"]}}\n' "$p" > "$w/domain.json"
  git -C "$w" init -q
}
WA=$R/wa; WB=$R/wb; WC=$R/wc; WE=$R/we; WF=$R/wf; WR=$R/wr
# WF: the same profile name as A (pa) from another directory, identical catalog
mkws "$WA" pa; mkws "$WB" pb; mkws "$WC" "$LONG"; mkws "$WE" "$EDGE"; mkws "$WF" pa
# WR: route names that are reserved as legacy aliases (profile, artifacts) next to alpha
mkws "$WR" pr
printf '{"servers":{"alpha":{"command":["python3","%s","alpha-fake"]},"profile":{"command":["python3","%s","profile-fake"]},"artifacts":{"command":["python3","%s","artifacts-fake"]}}}\n' \
  "$R/fake_mcp_server.py" "$R/fake_mcp_server.py" "$R/fake_mcp_server.py" > "$WR/.gojo/profiles/pr/mcp-catalog.json"
printf '{"schemaVersion":1,"profile":"pr","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["alpha","profile","artifacts"]}}\n' > "$WR/domain.json"
G() { node "$B/gojo.mjs" "$@"; }
GA() { GOJO_WORKSPACE=$WA G "$@"; }
GB() { GOJO_WORKSPACE=$WB G "$@"; }
GC() { GOJO_WORKSPACE=$WC G "$@"; }
GF() { GOJO_WORKSPACE=$WF G "$@"; }
GR() { GOJO_WORKSPACE=$WR G "$@"; }
LONG_TEXT='profile name is longer than 64 characters; MCP clients use /mcp/<name> instead of a profile address'
OLD_NOTE='the running gateway predates profile URLs; clients keep /mcp/<name> until gojo mcp up restarts it'
GWLOG="$R/state/mcp/logs/custom-mcps.log"
# served_row DOCTOR_LOG TEXT: exactly one WARN row "MCP gateway serves <TEXT>"
served_row() { [[ $(grep -F "MCP gateway serves $2" "$1" | grep -c WARN) == 1 ]]; }
# fake_gw HEALTH_JSON: a stand-in gateway on this run's port (an older engine, or a health
# document the real engine cannot produce). GET answers HEALTH_JSON; every request is logged
# as "METHOD PATH" to $R/fake-requests.log; POST gets an MCP initialize result.
FAKE=""
fake_gw() {
  python3 -I - "$GOJO_MCP_PORT" "$1" "$R/fake-requests.log" <<'PY' &
import http.server, json, sys
port, health, log = int(sys.argv[1]), sys.argv[2], sys.argv[3]
class H(http.server.BaseHTTPRequestHandler):
    def _send(self, body):
        data = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def _log(self):
        with open(log, "a", encoding="utf-8") as f:
            f.write(f"{self.command} {self.path}\n")
    def do_GET(self):
        self._log()
        self._send(health)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._log()
        self._send(json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2025-03-26",
                   "capabilities": {}, "serverInfo": {"name": "fake-gateway", "version": "1"}}}))
    def log_message(self, *args):
        pass
http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
PY
  FAKE=$!
  local i
  for i in $(seq 1 50); do (exec 3<>"/dev/tcp/127.0.0.1/$GOJO_MCP_PORT") 2>/dev/null && return 0; sleep 0.1; done
  return 1
}
fake_stop() { [[ -n $FAKE ]] && stop_pid "$FAKE"; wait "$FAKE" 2>/dev/null; FAKE=""; : > "$R/fake-requests.log"; }
pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && cat "$2" >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
gw_pid() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$PIDFILE" 2>/dev/null; }
# http METHOD PATH [BODY]: prints "<status> <body>" (Bearer from the gateway token file)
http() {
  python3 -I - "$BASE" "$GOJO_MCP_TOKEN_FILE" "$@" <<'PY'
import sys, urllib.request, urllib.error
base, token_file, method, path = sys.argv[1:5]
body = sys.argv[5].encode() if len(sys.argv) > 5 else None
req = urllib.request.Request(base + path, data=body, method=method, headers={
    "Authorization": "Bearer " + open(token_file).read().strip(), "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream"})
try:
    with urllib.request.urlopen(req, timeout=60) as r:
        print(r.status, r.read().decode())
except urllib.error.HTTPError as e:
    print(e.code, e.read().decode())
PY
}
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
health() { http GET / | python3 -I -c 'import json,sys; s=sys.stdin.read(); d=json.loads(s.split(" ",1)[1]); print(d.get(sys.argv[1]))' "$1"; }
# url_in FILE NAME: the URL a client config holds for NAME (JSON url, mcp-remote's last arg, or Codex url)
url_in() {
  python3 -I - "$1" "$2" <<'PY'
import json, sys
f, name = sys.argv[1:3]
if f.endswith(".toml"):
    import tomllib
    entry = tomllib.load(open(f, "rb")).get("mcp_servers", {}).get(name, {})
else:
    entry = json.load(open(f)).get("mcpServers", {}).get(name, {})
print(entry.get("url") or (entry.get("args") or [""])[-1])
PY
}
# all_at FORM: every machine-wide client (and Codex when tomllib exists) holds FORM for alpha and beta
all_at() {
  local n f
  for n in alpha beta; do
    for f in "$C" "$D"; do [[ $(url_in "$f" $n) == "$BASE${1//<n>/$n}" ]] || return 1; done
    [[ $HAVE_TOML == 0 || $(url_in "$X" $n) == "$BASE${1//<n>/$n}" ]] || return 1
  done
}
registered() { # registered STATUS_JSON ROUTE: the client ids with registered=true, comma-joined
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); s={x["name"]: x for x in d["servers"]}[sys.argv[2]]; print(",".join(c for c in ("claude-code","cursor","claude-desktop","codex") if s["registered"][c]))' "$1" "$2"
}
mcp_enabled() { # mcp_enabled WS true|false (doctor's gateway rows need mcp.enabled)
  python3 -I - "$1/domain.json" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d["mcp"]["enabled"] = sys.argv[2] == "true"
open(sys.argv[1], "w").write(json.dumps(d) + "\n")
PY
}
cd "$R"
for w in "$WA" "$WB" "$WC" "$WE" "$WF" "$WR"; do
  G trust --workspace "$w" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; exit 1; }
done

# 1. gojo mcp up in A: the gateway serves profile pa and every client gets its profile URLs
GA mcp up > "$R/up-a.log" 2>&1; rc=$?
t 'gojo mcp up in workspace A (profile pa) succeeds' "$R/up-a.log" eval "[[ $rc == 0 ]] && ! grep -q conflicting '$R/up-a.log'"
PID_A=$(gw_pid)
t "A's gateway serves profile pa" "" eval '[[ $(health profile) == pa ]]'
t "every client holds /profile/pa/mcp/<name>, Claude Code included" "$C" \
  eval 'all_at /profile/pa/mcp/"<n>" && [[ $(url_in "$WA/.mcp.json" alpha) == "$BASE/profile/pa/mcp/alpha" ]]'
t "A's Claude Code URL reaches the route" "" eval '[[ $(http POST /profile/pa/mcp/alpha "$INIT") == "200 "*alpha-fake* ]]'
GA mcp status > "$R/status-a.log" 2>&1
t 'gojo mcp status prints the profile route URL' "$R/status-a.log" \
  eval "grep -Fq 'routes:   $BASE/profile/pa/mcp/<name> (also /mcp/<name>)' '$R/status-a.log' && ! grep -q 'serving:' '$R/status-a.log'"

# 2. B, before its own mcp up: A's entries are not B's registrations, and status/doctor say so
cp "$WA/.mcp.json" "$WB/.mcp.json"
GB mcp clients --status --json > "$R/status-b.json" 2> "$R/status-b.err"; rc=$?
t "B's clients --status counts none of A's /profile/pa entries as registered" "$R/status-b.json" \
  eval "[[ $rc == 0 && -z \$(registered '$R/status-b.json' alpha) && -z \$(registered '$R/status-b.json' beta) ]]"
GA mcp clients --status --json > "$R/status-a.json" 2> "$R/status-a.err"
t "... while A's own --status counts them" "$R/status-a.json" \
  eval "[[ \$(registered '$R/status-a.json' alpha) == claude-code,cursor,claude-desktop$([[ $HAVE_TOML == 1 ]] && echo ,codex) ]]"
GB mcp status > "$R/status-b.log" 2>&1
t "gojo mcp status in B names the profile being served and the one B uses" "$R/status-b.log" \
  eval "grep -Fq 'serving:  profile pa; this workspace uses profile pb (gojo mcp up restarts it)' '$R/status-b.log' && grep -Fq 'routes:   $BASE/profile/pb/mcp/<name> (also /mcp/<name>)' '$R/status-b.log'"
mcp_enabled "$WB" true
GB doctor --offline > "$R/doctor-b.log" 2>&1
for label in Cursor 'Claude Desktop' Codex; do
  [[ $label == Codex && $HAVE_TOML == 0 ]] && continue
  t "doctor in B WARNs that $label points at another profile and names the fix" "$R/doctor-b.log" \
    eval "grep -F \"$label: alpha, beta point at another profile's gateway address; this workspace serves profile pb, and gojo mcp clients moves them to /profile/pb/mcp/<name>\" '$R/doctor-b.log' | grep -q WARN"
done
t "doctor in B WARNs about B's .mcp.json entries on another profile" "$R/doctor-b.log" \
  eval "grep -F \".mcp.json: alpha, beta use another profile's gateway address; gojo mcp clients moves them to /profile/pb/mcp/<name>\" '$R/doctor-b.log' | grep -q WARN"
t "doctor in B: the gateway row names B's route form" "$R/doctor-b.log" \
  eval "grep -Fq 'MCP gateway $BASE (routes at /profile/pb/mcp/<name>)' '$R/doctor-b.log'"
t "doctor in B WARNs, once, that the gateway serves profile pa while B uses pb" "$R/doctor-b.log" \
  served_row "$R/doctor-b.log" 'profile pa; this workspace uses profile pb (gojo mcp up restarts it)'
t "... and has no long-name row" "$R/doctor-b.log" eval "! grep -qF '$LONG_TEXT' '$R/doctor-b.log'"
GB mcp check alpha > "$R/check-b.log" 2>&1; rc=$?
t "gojo mcp check in B fails with the gateway's refusal, as B's clients would" "$R/check-b.log" \
  eval "[[ $rc != 0 ]] && grep -Fq 'this gateway serves gojo profile pa, not the one in this URL' '$R/check-b.log'"
mcp_enabled "$WB" false

# 3. gojo mcp up in B restarts A's gateway (identical catalogs, another profile) and moves the clients
GB mcp up > "$R/up-b.log" 2>&1; rc=$?
PID_B=$(gw_pid)
t "gojo mcp up in B succeeds without a conflict" "$R/up-b.log" eval "[[ $rc == 0 ]] && ! grep -q conflicting '$R/up-b.log'"
t "... and restarted A's gateway: identical catalogs under another profile are another gateway" "$R/up-b.log" \
  eval "[[ -n '$PID_B' && '$PID_B' != '$PID_A' ]] && ! kill -0 '$PID_A' 2>/dev/null && [[ \$(health profile) == pb ]]"
t "the machine-wide clients moved to /profile/pb/mcp/<name>" "$C" eval 'all_at /profile/pb/mcp/"<n>" && [[ $(url_in "$WB/.mcp.json" alpha) == "$BASE/profile/pb/mcp/alpha" ]]'
t "A's workspace .mcp.json is B's to leave alone" "$WA/.mcp.json" eval '[[ $(url_in "$WA/.mcp.json" alpha) == "$BASE/profile/pa/mcp/alpha" ]]'
OTHER="this gateway serves gojo profile pb, not the one in this URL; run gojo mcp up in the workspace you want, then reload this MCP client"
t "A's URL now gets 409 with the fixed text naming only the served profile" "" \
  eval '[[ $(http POST /profile/pa/mcp/alpha "$INIT") == "409 "*"\"message\": \"$OTHER\""* ]]'
t "B's URL and /mcp/<name> reach the route" "" \
  eval '[[ $(http POST /profile/pb/mcp/alpha "$INIT") == "200 "*alpha-fake* && $(http POST /mcp/beta "$INIT") == "200 "*beta-fake* ]]'
GB mcp clients --status --json > "$R/status-b2.json" 2> "$R/status-b2.err"
t "B's clients --status now counts every client as registered" "$R/status-b2.json" \
  eval "[[ \$(registered '$R/status-b2.json' alpha) == claude-code,cursor,claude-desktop$([[ $HAVE_TOML == 1 ]] && echo ,codex) ]]"
mcp_enabled "$WB" true
GB doctor --offline > "$R/doctor-b2.log" 2>&1
t "doctor in B: no other-profile rows, and the gateway row is ok" "$R/doctor-b2.log" \
  eval "! grep -q \"another profile's gateway address\" '$R/doctor-b2.log' && grep -F 'MCP gateway $BASE (routes at /profile/pb/mcp/<name>)' '$R/doctor-b2.log' | grep -vq FAIL"
t "... and no served-profile row" "$R/doctor-b2.log" eval "! grep -q 'MCP gateway serves' '$R/doctor-b2.log'"
GB mcp check alpha > "$R/check-b2.log" 2>&1; rc=$?
t "gojo mcp check in B now passes, through /profile/pb/mcp/alpha" "$R/check-b2.log" \
  eval "[[ $rc == 0 ]] && grep -q 'alpha-fake' '$R/check-b2.log' && grep -Fq '\"POST /profile/pb/mcp/alpha HTTP/1.1\" 200' '$GWLOG'"
mcp_enabled "$WB" false
mcp_enabled "$WA" true
GA doctor --offline > "$R/doctor-a2.log" 2>&1
t "doctor in A now WARNs that the gateway serves pb while A uses pa" "$R/doctor-a2.log" \
  served_row "$R/doctor-a2.log" 'profile pb; this workspace uses profile pa (gojo mcp up restarts it)'
mcp_enabled "$WA" false
GB mcp up > "$R/up-b-again.log" 2>&1
t "a second mcp up in B keeps the gateway and changes no client" "$R/up-b-again.log" \
  eval "[[ \$(gw_pid) == '$PID_B' ]] && grep -Fq '(already up)' '$R/up-b-again.log' && ! grep -Eq 'upgraded|conflicting' '$R/up-b-again.log'"

# 4. back to A: restarted again, and the clients follow
GA mcp up > "$R/up-a2.log" 2>&1; rc=$?
t "gojo mcp up in A again restarts the gateway for pa and moves the clients back" "$R/up-a2.log" \
  eval "[[ $rc == 0 && \$(gw_pid) != '$PID_B' && \$(health profile) == pa ]] && all_at /profile/pa/mcp/'<n>' && ! grep -q conflicting '$R/up-a2.log'"

# 5. a profile name over 64 characters cannot be a URL segment: /mcp/<name> everywhere
GC mcp clients > "$R/clients-c.log" 2>&1; rc=$?
t "a 65-character profile name keeps every client at /mcp/<name>, Claude Code included" "$R/clients-c.log" \
  eval "[[ $rc == 0 ]] && ! grep -q conflicting '$R/clients-c.log' && all_at /mcp/'<n>' && [[ \$(url_in '$WC/.mcp.json' alpha) == '$BASE/mcp/alpha' ]]"
t "... gojo mcp clients warns once with the fixed text and never prints the name" "$R/clients-c.log" \
  eval "[[ \$(grep -cF '$LONG_TEXT' '$R/clients-c.log') == 1 ]] && ! grep -q '$LONG' '$R/clients-c.log'"
GC mcp up > "$R/up-c.log" 2>&1; rc=$?
t "... and its gateway serves no profile (health profile null) and answers /mcp/<name>" "$R/up-c.log" \
  eval "[[ $rc == 0 && \$(health profile) == None ]] && [[ \$(http POST /mcp/alpha '$INIT') == '200 '*alpha-fake* ]]"
# (mcp up's own "profile:" note names the workspace's profile; the warning itself never does)
t "... gojo mcp up warns once too, and passes no --profile-name to the gateway" "$R/up-c.log" \
  eval "[[ \$(grep -cF '$LONG_TEXT' '$R/up-c.log') == 1 ]] && ! grep -F 'longer than 64' '$R/up-c.log' | grep -q '$LONG' && ! ps -ww -o args= -p \"\$(gw_pid)\" | grep -q -- '--profile-'"
mcp_enabled "$WB" true
GB doctor --offline > "$R/doctor-b3.log" 2>&1
t "doctor in B WARNs that the gateway serves no profile" "$R/doctor-b3.log" \
  served_row "$R/doctor-b3.log" 'no profile; this workspace uses profile pb (gojo mcp up restarts it)'
mcp_enabled "$WB" false
GC mcp status > "$R/status-c.log" 2>&1
t "... gojo mcp status prints /mcp/<name> as the route URL" "$R/status-c.log" \
  eval "grep -Eq 'routes: +$BASE/mcp/<name>\$' '$R/status-c.log'"
mcp_enabled "$WC" true
GC doctor --offline > "$R/doctor-c.log" 2>&1
t "... doctor's gateway row has no profile form" "$R/doctor-c.log" \
  eval "grep -E 'MCP gateway $BASE\$' '$R/doctor-c.log' | grep -vq FAIL && ! grep -q 'routes at /profile' '$R/doctor-c.log'"
t "... doctor shows the long-name WARN row once, without the name, and no served-profile row" "$R/doctor-c.log" \
  eval "[[ \$(grep -F '$LONG_TEXT' '$R/doctor-c.log' | grep -c WARN) == 1 ]] && ! grep -F 'longer than 64' '$R/doctor-c.log' | grep -q '$LONG' && ! grep -q 'MCP gateway serves' '$R/doctor-c.log'"
mcp_enabled "$WC" false
GOJO_WORKSPACE=$WE G mcp clients > "$R/clients-e.log" 2>&1; rc=$?
t "a 64-character profile name is still a URL segment, with no long-name warning" "$R/clients-e.log" \
  eval "[[ $rc == 0 ]] && all_at /profile/$EDGE/mcp/'<n>' && ! grep -q conflicting '$R/clients-e.log' && ! grep -qF '$LONG_TEXT' '$R/clients-e.log'"

# 6. the same profile name from another directory (--profile-dir) is another gateway
GA mcp up > "$R/up-a3.log" 2>&1; rc=$?
PID_A3=$(gw_pid); FP_A3=$(health fingerprint)
t "gojo mcp up in A passes --profile-name pa and A's profile directory to the gateway" "$R/up-a3.log" \
  eval "[[ $rc == 0 ]] && ps -ww -o args= -p '$PID_A3' | grep -Fq -- '--profile-name pa' && ps -ww -o args= -p '$PID_A3' | grep -Fq -- '--profile-dir $WA/.gojo/profiles/pa'"
GF mcp status > "$R/status-f.log" 2>&1
t "gojo mcp status in F (also pa, another directory) says mcp up will restart the gateway" "$R/status-f.log" \
  eval "grep -Fq 'running (different catalog; gojo mcp up will restart it)' '$R/status-f.log' && ! grep -q 'serving:' '$R/status-f.log'"
GF mcp up > "$R/up-f.log" 2>&1; rc=$?
PID_F=$(gw_pid)
t "gojo mcp up in F restarts it for F's directory (new pid and fingerprint, still profile pa)" "$R/up-f.log" \
  eval "[[ $rc == 0 && -n '$PID_F' && '$PID_F' != '$PID_A3' && \$(health profile) == pa && \$(health fingerprint) != '$FP_A3' ]] \
    && grep -Fq 'gateway is running a different catalog; restarting it for this profile' '$R/up-f.log' \
    && ps -ww -o args= -p '$PID_F' | grep -Fq -- '--profile-dir $WF/.gojo/profiles/pa'"
t "... the clients keep their /profile/pa URLs (nothing to upgrade)" "$R/up-f.log" \
  eval "all_at /profile/pa/mcp/'<n>' && ! grep -Eq 'upgraded|conflicting' '$R/up-f.log'"
GF mcp up > "$R/up-f2.log" 2>&1
t "... and a second mcp up in F keeps that gateway" "$R/up-f2.log" \
  eval "[[ \$(gw_pid) == '$PID_F' ]] && grep -Fq '(already up)' '$R/up-f2.log'"

GF mcp down > "$R/down.log" 2>&1
t 'gojo mcp down stops the gateway' "$R/down.log" eval '! (exec 3<>"/dev/tcp/127.0.0.1/$GOJO_MCP_PORT") 2>/dev/null'

# 7. stand-in gateways: an engine older than 0.39 (health without "profile"), and a served
# name that is not a valid profile segment
fake_gw '{"status":"ok","engine":"gojo-mcp","servers":["alpha","beta"],"auth_required":true}' || bad 'the pre-0.39 stand-in gateway did not start'
GB mcp clients > "$R/clients-old.log" 2>&1; rc=$?
t "with a pre-0.39 gateway running, client sync prints the fixed note once" "$R/clients-old.log" \
  eval "[[ $rc == 0 && \$(grep -cF '$OLD_NOTE' '$R/clients-old.log') == 1 ]] && ! grep -q conflicting '$R/clients-old.log'"
t "... and writes /mcp/<name> for every client, Claude Code included: no profile form anywhere (C2)" "$C" \
  eval "all_at /mcp/'<n>' && [[ \$(url_in '$WB/.mcp.json' alpha) == '$BASE/mcp/alpha' ]] && ! grep -q '/profile/' '$C' '$D' '$WB/.mcp.json' && { [[ $HAVE_TOML == 0 ]] || ! grep -q '/profile/' '$X'; }"
mcp_enabled "$WB" true
GB mcp check alpha > "$R/check-old.log" 2>&1; rc=$?
t "gojo mcp check against it POSTs /mcp/alpha, never the profile form" "$R/check-old.log" \
  eval "[[ $rc == 0 ]] && grep -qx 'POST /mcp/alpha' '$R/fake-requests.log' && ! grep -q '^POST /profile/' '$R/fake-requests.log'"
GB doctor --offline > "$R/doctor-old.log" 2>&1
t "doctor: no served-profile row for a gateway whose health has no profile key" "$R/doctor-old.log" \
  eval "! grep -q 'MCP gateway serves' '$R/doctor-old.log'"
fake_stop
fake_gw '{"status":"ok","engine":"gojo-mcp","servers":["alpha","beta"],"auth_required":true,"profile":"x/../evilname"}' || bad 'the stand-in gateway did not start'
GB doctor --offline > "$R/doctor-evil.log" 2>&1
t "doctor: a served name that is not a valid segment is never printed (generic row)" "$R/doctor-evil.log" \
  eval "served_row '$R/doctor-evil.log' 'another profile; this workspace uses profile pb (gojo mcp up restarts it)' && ! grep -q evilname '$R/doctor-evil.log'"
GB mcp check alpha > "$R/check-evil.log" 2>&1
t "gojo mcp check against a 0.39 gateway POSTs B's profile form" "$R/check-evil.log" \
  eval "grep -qx 'POST /profile/pb/mcp/alpha' '$R/fake-requests.log' && ! grep -qx 'POST /mcp/alpha' '$R/fake-requests.log'"
GB mcp status > "$R/status-evil.log" 2>&1
t "gojo mcp status: a served name that is not a valid segment is never printed (fixed text)" "$R/status-evil.log" \
  eval "grep -Fq 'serving:  another profile; this workspace uses profile pb (gojo mcp up restarts it)' '$R/status-evil.log' && ! grep -q evilname '$R/status-evil.log'"
mcp_enabled "$WB" false
fake_stop
# whatever answers on the port may not be gojo's: a served "profile" that is a terminal
# escape, an object or a number is never echoed by gojo mcp status; null still reads as such
# (987654321 cannot be a port or pid, so it cannot appear in the output by chance)
for odd in esc:'"\u001b]0;pwnedtitle\u0007tail"' object:'{"name":"objectname"}' number:'987654321'; do
  fake_gw "{\"status\":\"ok\",\"engine\":\"gojo-mcp\",\"servers\":[\"alpha\",\"beta\"],\"auth_required\":true,\"profile\":${odd#*:}}" || bad 'the stand-in gateway did not start'
  GB mcp status > "$R/status-odd.log" 2>&1
  t "gojo mcp status: a served profile that is ${odd%%:*} prints the fixed text, never the value" "$R/status-odd.log" \
    eval "grep -Fq 'serving:  another profile; this workspace uses profile pb (gojo mcp up restarts it)' '$R/status-odd.log' && ! grep -q \$'[\\x1b\\x07]' '$R/status-odd.log' && ! grep -Eq 'pwnedtitle|objectname|object Object|987654321' '$R/status-odd.log'"
  fake_stop
done
fake_gw '{"status":"ok","engine":"gojo-mcp","servers":["alpha","beta"],"auth_required":true,"profile":null}' || bad 'the stand-in gateway did not start'
GB mcp status > "$R/status-null.log" 2>&1
t "gojo mcp status: a gateway serving no profile reads 'no profile URLs'" "$R/status-null.log" \
  eval "grep -Fq 'serving:  no profile URLs; this workspace uses profile pb (gojo mcp up restarts it)' '$R/status-null.log'"
fake_stop
GB mcp clients > "$R/clients-none.log" 2>&1
t "with no gateway running, client sync writes the profile form again, with no note" "$R/clients-none.log" \
  eval "all_at /profile/pb/mcp/'<n>' && ! grep -qF '$OLD_NOTE' '$R/clients-none.log'"
# doctor's .mcp.json rows under the default style, one per form an entry still uses
python3 -I - "$WB/.mcp.json" "$BASE" <<'PY'
import json, sys
f, base = sys.argv[1:3]
d = json.load(open(f))
d["mcpServers"]["alpha"]["url"] = base + "/mcp/alpha"
d["mcpServers"]["beta"]["url"] = base + "/beta"
open(f, "w").write(json.dumps(d, indent=2) + "\n")
PY
mcp_enabled "$WB" true
GB doctor --offline > "$R/doctor-forms.log" 2>&1
WHY='(a tracked .mcp.json is never edited; GOJO_MCP_CLAUDE_CODE_URLS=mcp or legacy keeps an address a managed allowlist accepts)'
t "doctor: an entry at /mcp/<name> gets the default-style row, once" "$R/doctor-forms.log" \
  eval "[[ \$(grep -F '.mcp.json: alpha uses the gateway address /mcp/<name>; gojo mcp clients moves it to /profile/pb/mcp/<name> $WHY' '$R/doctor-forms.log' | grep -c WARN) == 1 ]]"
t "doctor: an entry at the deprecated /<name> gets its own row, once" "$R/doctor-forms.log" \
  eval "[[ \$(grep -F '.mcp.json: beta uses the deprecated gateway address /<name>; gojo mcp clients moves it to /profile/pb/mcp/<name> $WHY' '$R/doctor-forms.log' | grep -c WARN) == 1 ]]"
mcp_enabled "$WB" false

# 8. route names reserved as legacy aliases get the profile form under the legacy style
GOJO_MCP_CLAUDE_CODE_URLS=legacy GR mcp clients > "$R/clients-r.log" 2>&1; rc=$?
t "legacy style: alpha keeps /alpha, while 'profile' and 'artifacts' get /profile/pr/mcp/<name>" "$R/clients-r.log" \
  eval "[[ $rc == 0 && \$(url_in '$WR/.mcp.json' alpha) == '$BASE/alpha' && \$(url_in '$WR/.mcp.json' profile) == '$BASE/profile/pr/mcp/profile' && \$(url_in '$WR/.mcp.json' artifacts) == '$BASE/profile/pr/mcp/artifacts' ]] && ! grep -q conflicting '$R/clients-r.log'"
mcp_enabled "$WR" true
GOJO_MCP_CLAUDE_CODE_URLS=legacy GR doctor --offline > "$R/doctor-r.log" 2>&1
t "... and doctor (legacy style) flags none of them" "$R/doctor-r.log" \
  eval "! grep -F '.mcp.json:' '$R/doctor-r.log' | grep -q 'gateway address'"
mcp_enabled "$WR" false
[[ $HAVE_TOML == 0 ]] && echo '# Codex cases checked only when Python has tomllib (3.11+); skipped here'

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) mcp-profiles checks failed"; exit 1; fi
echo "PASS: $pass mcp-profiles tests"
