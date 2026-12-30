#!/bin/bash
# gojo console, Node side (plan 2.7, 3.3): `gojo console api <op> --api 1` against
# a temp registry with two workspaces and a home profile, then end to end through
# a real gateway started by gojo mcp up (gojo writes the bridge spec to a 0600
# file and passes --console-bridge-file; never the spec on argv), signed in with
# gojo console open (PATH shim instead of a browser).
# Asserts: overview/workspace/client-set/clients-sync/doctor/refresh documents;
# name/server/client/API-version validation; refresh runs exactly
#   sync --no-plugins --no-mcp --no-agents, mcp clients, doctor --json --offline
# with stdin closed and never a trust/-y/install/update-lock flag (a wrapper
# gojo.mjs records every invocation); an untrusted workspace fails closed fast;
# bridge output is ANSI-stripped, URL-masked and scrubbed of every stored
# credential; the bridge env never carries a route credential.
# Temp HOME/state/config/secrets/CLAUDE_CONFIG_DIR/CODEX_HOME, ephemeral port.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-console-bridge.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-console-bridge.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
command -v curl >/dev/null || { echo "curl missing; skipping"; exit 0; }
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
CANARY=canary-console-bridge-8f2c61d0
CANARY2=canary-second-store-value-77a1
PROXYPW=proxy-pw-canary-5c1e9a   # a proxy password: allowed in the 0600 bridge file, never on any argv
PROXY="http://u:$PROXYPW@proxy.invalid:8080"
# Every gojo invocation from this bundle (the bridge itself and the children it
# spawns through <bundle>/gojo.mjs) is recorded; `sync` also prints noise a real
# tool could print: colour codes, a URL with userinfo and a token, a credential.
mv "$B/gojo.mjs" "$B/gojo-real.mjs"
cat > "$B/gojo.mjs" <<JS
#!/usr/bin/env node
import fs from 'node:fs';
let stdin = 'unknown';
try { const st = fs.fstatSync(0); stdin = st.isFIFO() ? 'pipe' : st.isCharacterDevice() ? 'char' : st.isFile() ? 'file' : st.isSocket() ? 'socket' : 'other'; } catch { stdin = 'closed'; }
fs.appendFileSync('$R/argv.jsonl', JSON.stringify({ argv: process.argv.slice(2), tty: Boolean(process.stdin.isTTY), stdin, cwd: process.cwd(),
  env: Object.keys(process.env).sort(), leaked: Object.values(process.env).some((v) => v.includes('$CANARY') || v.includes('$CANARY2')) }) + '\n');
if (process.argv[2] === 'sync' && fs.existsSync('$R/noise')) {
  console.log('\u001b[31mcoloured sync line\u001b[0m');
  console.log('fetching https://someone:$CANARY@git.example.invalid/x.git?access_token=$CANARY2');
  console.error('the store holds $CANARY');
}
await import('./gojo-real.mjs');
JS
for opener in open xdg-open; do
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/opened.log"\nexit 0\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"
done
export PATH="$R/bin:$PATH"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT=$PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$PORT"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_MCP_CONSOLE
URL=http://127.0.0.1:$PORT
PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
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
  local gw; gw=$(gw_pid)
  G mcp down > /dev/null 2>&1
  [[ -n $gw ]] && stop_pid "$gw"
  reap_rest
  # GOJO_TEST_KEEP=1 keeps the temp tree for debugging (it holds canaries).
  if [[ -n ${GOJO_TEST_KEEP:-} ]]; then echo "kept $R" >&2; else { r_ok && rm -rf "$R"; }; fi
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too

# ── fixture: a home profile, two registered workspaces and a stale entry ────
# wstwo's folder name carries a stored credential value, so every op that
# prints its path exercises the bridge's scrubber on real output.
W1="$R/ws/wsone"; W2="$R/ws/wstwo-$CANARY2"; HP="$GOJO_CONFIG_HOME/profiles/fixprof"
mkdir -p "$W1" "$W2" "$HP" "$HOME/.cursor"
printf '%s\n' '{"schemaVersion":1,"name":"fixprof","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}' > "$HP/gojo.json"
printf '%s\n' '{"servers":{"alpha":{"url":"http://example.invalid/a","requiredEnv":["ALPHA_KEY"]},"beta":{"url":"http://example.invalid/b"},"gamma":{"url":"http://example.invalid/c"}}}' > "$HP/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$HP/plugins.json"
printf '%s\n' '{"schemaVersion":1,"profile":"fixprof","teamName":"teamone","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["alpha","beta"]}}' > "$W1/domain.json"
# wstwo declares a repository test command: a gated entry that stays in the
# trust surface under --no-mcp, so its sync must fail closed (an empty surface
# is trusted by design and would not exercise the gate).
printf '%s\n' '{"schemaVersion":1,"profile":"base","teamName":"teamtwo","repositories":{"root":"repos","items":[{"path":"shop/api","repo":"file:///nowhere/api.git","test":"npm test"}],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$W2/domain.json"
for w in "$W1" "$W2"; do git -C "$w" init -qb main; done
printf '{"workspace":"%s","workspaces":[{"name":"wsone","path":"%s","teamName":"teamone"},{"name":"wstwo","path":"%s","teamName":"teamtwo"},{"name":"gone","path":"%s"}],"trustMigrated":true}\n' \
  "$W1" "$W1" "$W2" "$R/ws/gone" > "$GOJO_CONFIG_HOME/settings.json"
printf '{"ALPHA_KEY":"%s","UNUSED_TOKEN":"%s"}\n' "$CANARY" "$CANARY2" > "$GOJO_SECRETS_FILE"
chmod 600 "$GOJO_SECRETS_FILE"

pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && sed -e "s/$CANARY/<CANARY>/g" -e "s/$CANARY2/<CANARY2>/g" "$2" | head -40 >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
# api OUT OP [args...] < stdin-json: run the bridge; exit status in $rc
api() { local out=$1; shift; G console api "$@" > "$out" 2> "$out.err"; rc=$?; }
# js FILE 'expr': assert a JS expression over the parsed JSON document j
js() { node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const ok=(function(){return eval(process.argv[2])})();if(!ok){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }
# events FILE 'expr': same over the NDJSON events array e
events() { node -e 'const fs=require("fs");const e=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map((l)=>JSON.parse(l));const ok=(function(){return eval(process.argv[2])})();if(!ok){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }
clean() { ! grep -Fq "$CANARY" "$@" && ! grep -Fq "$CANARY2" "$@"; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@"; }
cd "$R"

G trust --workspace "$W1" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; exit 1; }

# ── overview ────────────────────────────────────────────────────────────────
api "$R/overview.json" overview --api 1 <<< '{}'
t 'overview exits 0 with one JSON document' "$R/overview.json.err" eval "[[ $rc == 0 ]] && js '$R/overview.json' 'j.schema===1'"
t 'overview lists every registered workspace with the default marker' "$R/overview.json" \
  js "$R/overview.json" 'JSON.stringify(j.workspaces.map(w=>[w.name,w.default,w.valid]))===JSON.stringify([["wsone",true,true],["wstwo",false,true],["gone",false,false]])'
t 'overview carries team, path and profile per workspace' "$R/overview.json" \
  js "$R/overview.json" "const w=j.workspaces[0]; w.team==='teamone' && w.path==='$W1' && w.profile==='fixprof' && j.workspaces[1].profile==='base'"
t 'a stored credential value inside a printed path is redacted' "$R/overview.json" \
  eval "js '$R/overview.json' \"j.workspaces[1].path==='$R/ws/wstwo-<redacted>'\" && clean '$R/overview.json' '$R/overview.json.err'"
t 'overview lists environments and which workspaces use them' "$R/overview.json" \
  js "$R/overview.json" "const f=j.profiles.find(p=>p.name==='fixprof'), b=j.profiles.find(p=>p.name==='base'); f&&f.kind==='home'&&f.dir==='$HP'&&JSON.stringify(f.used_by)==='[\"wsone\"]' && b&&b.kind==='bundled'&&b.used_by.includes('wstwo')"
t 'overview objects carry only allowlisted fields' "$R/overview.json" \
  js "$R/overview.json" "j.workspaces.every(w=>Object.keys(w).every(k=>['name','path','team','default','serving','profile','valid','artifacts'].includes(k))) && j.profiles.every(p=>Object.keys(p).every(k=>['name','kind','dir','used_by'].includes(k)))"
api "$R/ov-extra.json" overview --api 1 <<< '{"x":1}'
t 'an unexpected request field is refused (exit 2, bad_request)' "$R/ov-extra.json" eval "[[ $rc == 2 ]] && js '$R/ov-extra.json' 'j.error.code===\"bad_request\"'"

# ── API version, op and name validation ─────────────────────────────────────
api "$R/v-api2.json" overview --api 2 <<< '{}'
t '--api 2: exit 3 bridge_unavailable naming gojo mcp restart' "$R/v-api2.json" \
  eval "[[ $rc == 3 ]] && js '$R/v-api2.json' 'j.error.code===\"bridge_unavailable\" && /gojo mcp restart/.test(j.error.message)'"
api "$R/v-noapi.json" overview <<< '{}'
t 'no --api: refused as bridge_unavailable' "$R/v-noapi.json" eval "[[ $rc == 3 ]]"
api "$R/v-op.json" setup --api 1 --name wsone <<< '{}'
t 'an op outside the allowlist: exit 2 bad_request' "$R/v-op.json" eval "[[ $rc == 2 ]] && js '$R/v-op.json' 'j.error.code===\"bad_request\"'"
api "$R/v-extra.json" doctor extra --api 1 --name wsone <<< '{}'
# The CLI arity layer refuses this before the op runs (plain-text usage error,
# exit 1); the engine never sends a positional after the op.
t 'a stray positional after the op is refused with no document on stdout' "$R/v-extra.json.err" \
  eval "[[ $rc != 0 && ! -s '$R/v-extra.json' ]] && grep -q extra '$R/v-extra.json.err'"
api "$R/v-unknown.json" workspace --api 1 --name nosuch <<< '{}'
t 'an unregistered workspace name: exit 2 not_found' "$R/v-unknown.json" eval "[[ $rc == 2 ]] && js '$R/v-unknown.json' 'j.error.code===\"not_found\"'"
api "$R/v-gone.json" workspace --api 1 --name gone <<< '{}'
t 'a registered name whose folder is gone: not_found' "$R/v-gone.json" eval "[[ $rc == 2 ]] && js '$R/v-gone.json' 'j.error.code===\"not_found\"'"
for name in '../wsone' "$W1" '.hidden' 'a b' '-x'; do
  api "$R/v-name.json" workspace --api 1 --name "$name" <<< '{}'
  t "workspace name '$name' is refused as bad_request (never resolved as a path)" "$R/v-name.json" eval "[[ $rc == 2 ]] && js '$R/v-name.json' 'j.error.code===\"bad_request\"'"
done
api "$R/v-noname.json" workspace --api 1 <<< '{}'
t 'a workspace op without --name is refused' "$R/v-noname.json" eval "[[ $rc == 2 ]]"
api "$R/v-wsflag.json" workspace --api 1 --name wsone --workspace "$W1" <<< '{}'
t '--workspace is refused (requests never carry paths)' "$R/v-wsflag.json" eval "[[ $rc == 2 ]]"

# ── workspace ───────────────────────────────────────────────────────────────
api "$R/ws1.json" workspace --api 1 --name wsone <<< '{}'
t 'workspace document for wsone' "$R/ws1.json.err" \
  eval "[[ $rc == 0 ]] && js '$R/ws1.json' \"j.schema===1 && j.workspace.name==='wsone' && j.workspace.path==='$W1' && j.workspace.team==='teamone' && j.doctor===null\""
t 'workspace MCP matrix: selected servers x four clients, enabled and registered' "$R/ws1.json" \
  js "$R/ws1.json" "const ids=['claude-code','cursor','claude-desktop','codex']; const s=Object.fromEntries(j.mcp.servers.map(x=>[x.name,x])); s.alpha&&s.beta && ids.every(i=>s.alpha.enabled[i]===true && typeof s.alpha.registered[i]==='boolean') && s.alpha.kind==='url'"
t 'workspace document leaks no credential' "$R/ws1.json" clean "$R/ws1.json" "$R/ws1.json.err"

# ── client-set ──────────────────────────────────────────────────────────────
api "$R/cs1.json" client-set --api 1 --name wsone <<< '{"server":"alpha","client":"cursor","enabled":false}'
t 'client-set disables alpha for Cursor' "$R/cs1.json.err" \
  eval "[[ $rc == 0 ]] && js '$R/cs1.json' 'j.schema===1 && j.server===\"alpha\" && j.client===\"cursor\" && j.enabled===false && j.changed===true && Array.isArray(j.notes)'"
t '... through domain.local.json mcp.clients' "" js "$W1/domain.local.json" 'JSON.stringify(j.mcp.clients)==="{\"cursor\":{\"disabled\":[\"alpha\"]}}"'
api "$R/cs2.json" client-set --api 1 --name wsone <<< '{"server":"alpha","client":"cursor","enabled":false}'
t 'the same toggle again reports changed=false' "$R/cs2.json" eval "[[ $rc == 0 ]] && js '$R/cs2.json' 'j.changed===false'"
api "$R/cs3.json" client-set --api 1 --name wsone <<< '{"server":"alpha","client":"cursor","enabled":true}'
t 'client-set re-enables it' "$R/cs3.json" eval "[[ $rc == 0 ]] && js '$R/cs3.json' 'j.enabled===true && j.changed===true'"
for req in '{"server":"alpha","client":"vscode","enabled":true}:bad_request' '{"server":"gamma","client":"cursor","enabled":true}:bad_request' \
           '{"server":"nosuch","client":"cursor","enabled":true}:not_found' '{"server":"alpha","client":"cursor","enabled":"no"}:bad_request' \
           '{"server":"../alpha","client":"cursor","enabled":true}:bad_request' '{"server":"alpha","client":"cursor","enabled":true,"extra":1}:bad_request' \
           '[true]:bad_request' 'not json:bad_request'; do
  want=${req##*:}; body=${req%:*}
  cp "$W1/domain.local.json" "$R/local.before" 2>/dev/null || rm -f "$R/local.before"
  api "$R/cs-bad.json" client-set --api 1 --name wsone <<< "$body"
  t "client-set refuses $body ($want)" "$R/cs-bad.json" eval "[[ $rc == 2 ]] && js '$R/cs-bad.json' 'j.error.code===\"$want\"'"
done
t 'refused toggles changed nothing' "" eval "[[ ! -e '$R/local.before' ]] || cmp -s '$R/local.before' '$W1/domain.local.json'"

# ── a workspace whose Git profile is not on this machine: no clone, no fetch ─
# (own registry, so the main fixture's overview is unchanged)
WR="$R/ws/remote"; mkdir -p "$WR" "$R/config-remote"; git -C "$WR" init -qb main
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"remote","source":"https://example.invalid/profile.git"},"repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["alpha"]}}' > "$WR/domain.json"
printf '{"workspace":"%s","workspaces":[{"name":"remote","path":"%s"}],"trustMigrated":true}\n' "$WR" "$WR" > "$R/config-remote/settings.json"
had_sources=0; [[ -e $GOJO_STATE_DIR/profile-sources ]] && had_sources=1
export GOJO_CONFIG_HOME="$R/config-remote"
api "$R/remote-ov.json" overview --api 1 <<< '{}'
api "$R/remote-ws.json" workspace --api 1 --name remote <<< '{}'; rc_ws=$rc
api "$R/remote-cs.json" client-set --api 1 --name remote <<< '{"server":"alpha","client":"cursor","enabled":false}'; rc_cs=$rc
export GOJO_CONFIG_HOME="$R/config"
t 'overview lists a workspace whose Git profile is not cached' "$R/remote-ov.json.err" \
  js "$R/remote-ov.json" 'j.schema===1 && j.workspaces.map(w=>w.name).join()==="remote"'
t 'its workspace page is a reduced offline document (lock not ok, no MCP servers, says Refresh fetches it)' "$R/remote-ws.json.err" \
  eval "[[ $rc_ws == 0 ]] && js '$R/remote-ws.json' 'j.schema===1 && j.workspace.name===\"remote\" && j.lock.ok===false && j.lock.problems.some(p=>/not on this machine yet/.test(p)) && j.mcp.servers.length===0 && j.doctor===null'"
t 'client-set on it is bad_request and writes nothing' "$R/remote-cs.json" \
  eval "[[ $rc_cs == 2 ]] && js '$R/remote-cs.json' 'j.error.code===\"bad_request\"' && [[ ! -e '$WR/domain.local.json' ]]"
t 'no page read cloned or fetched the profile' "" \
  eval "[[ $had_sources == 1 || ! -e '$GOJO_STATE_DIR/profile-sources' ]] && [[ ! -e '$R/config-remote/cache/profiles' ]]"

# ── clients-sync and doctor ─────────────────────────────────────────────────
api "$R/sync.json" clients-sync --api 1 --name wsone <<< '{}'
t 'clients-sync answers {schema, ok, lines}' "$R/sync.json.err" \
  eval "[[ $rc == 0 ]] && js '$R/sync.json' 'j.schema===1 && j.ok===true && j.lines.some(l=>/Cursor/.test(l))'"
t 'clients-sync really registered the routes' "" js "$HOME/.cursor/mcp.json" 'j.mcpServers.alpha && j.mcpServers.beta'
# 0.39: entries are at /profile/fixprof/mcp/<n>. An entry naming another profile is not
# registered in the workspace matrix, and clients-sync moves it back.
PF="$URL/profile/fixprof/mcp"
t 'clients-sync writes the profile form' "$HOME/.cursor/mcp.json" js "$HOME/.cursor/mcp.json" "j.mcpServers.alpha.url==='$PF/alpha' && j.mcpServers.beta.url==='$PF/beta'"
node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,"utf8"));j.mcpServers.alpha.url=process.argv[2];fs.writeFileSync(f,JSON.stringify(j,null,2))' "$HOME/.cursor/mcp.json" "$URL/profile/otherprof/mcp/alpha"
api "$R/ws-other.json" workspace --api 1 --name wsone <<< '{}'
t 'matrix: a Cursor entry at /profile/otherprof/ is not registered; beta still is' "$R/ws-other.json" \
  js "$R/ws-other.json" "const s=Object.fromEntries(j.mcp.servers.map(x=>[x.name,x])); s.alpha.registered.cursor===false && s.beta.registered.cursor===true"
t '... and the page never names the other profile' "$R/ws-other.json" eval "! grep -q otherprof '$R/ws-other.json' '$R/ws-other.json.err'"
api "$R/sync-other.json" clients-sync --api 1 --name wsone <<< '{}'
t 'clients-sync moves it to /profile/fixprof/, no conflict' "$R/sync-other.json" \
  eval "[[ $rc == 0 ]] && js '$R/sync-other.json' 'j.ok===true && !j.lines.some(l=>/conflict/i.test(l))' && js '$HOME/.cursor/mcp.json' \"j.mcpServers.alpha.url==='$PF/alpha'\""
api "$R/ws-moved.json" workspace --api 1 --name wsone <<< '{}'
t '... and the matrix shows it registered again' "$R/ws-moved.json" js "$R/ws-moved.json" "j.mcp.servers.find(x=>x.name==='alpha').registered.cursor===true"
: > "$R/argv.jsonl"
api "$R/doctor.json" doctor --api 1 --name wsone <<< '{}'
t 'doctor answers {schema, doctor:{ran_at, ok, failures, warnings, skipped, checks}}' "$R/doctor.json.err" \
  eval "[[ $rc == 0 ]] && js '$R/doctor.json' 'const d=j.doctor; j.schema===1 && typeof d.ran_at===\"string\" && typeof d.ok===\"boolean\" && Number.isInteger(d.failures) && Number.isInteger(d.warnings) && Number.isInteger(d.skipped) && d.checks.length>0 && d.checks.every(c=>[\"ok\",\"warn\",\"fail\",\"skip\"].includes(c.level) && Object.keys(c).length===2)'"
t 'doctor runs gojo doctor --json --offline --workspace <path>, stdin closed' "$R/argv.jsonl" \
  events "$R/argv.jsonl" "e.some(x=>JSON.stringify(x.argv)===JSON.stringify(['doctor','--json','--offline','--workspace','$W1']) && x.tty===false && x.stdin!=='pipe')"
t 'doctor output leaks no credential' "$R/doctor.json" clean "$R/doctor.json" "$R/doctor.json.err"

# ── refresh (trusted workspace): exact child argv, scrubbed lines ───────────
: > "$R/argv.jsonl"; touch "$R/noise"
api "$R/refresh.ndjson" refresh --api 1 --name wsone <<< '{}'
rm -f "$R/noise"
t 'refresh exits 0 and streams NDJSON events' "$R/refresh.ndjson.err" \
  eval "[[ $rc == 0 ]] && events '$R/refresh.ndjson' 'e[0].event===\"start\" && JSON.stringify(e[0].steps)===JSON.stringify([\"sync\",\"clients\",\"doctor\"]) && e.at(-1).event===\"done\"'"
t 'every step reports running then a final state with its exit code' "$R/refresh.ndjson" \
  events "$R/refresh.ndjson" '["sync","clients","doctor"].every(s=>e.some(x=>x.event==="step"&&x.name===s&&x.state==="running") && e.some(x=>x.event==="step"&&x.name===s&&["ok","failed","skipped"].includes(x.state)&&"exit" in x&&"truncated" in x))'
t 'the sync and clients steps succeed on a trusted workspace; a doctor event carries the result' "$R/refresh.ndjson" \
  events "$R/refresh.ndjson" 'const st=(n)=>e.filter(x=>x.event==="step"&&x.name===n).at(-1).state; st("sync")==="ok" && st("clients")==="ok" && e.some(x=>x.event==="doctor"&&typeof x.doctor.ok==="boolean")'
t 'refresh runs exactly sync --no-plugins --no-mcp --no-agents --workspace <path>' "$R/argv.jsonl" \
  events "$R/argv.jsonl" "e.filter(x=>x.argv[0]==='sync').map(x=>JSON.stringify(x.argv)).join()===JSON.stringify(['sync','--no-plugins','--no-mcp','--no-agents','--workspace','$W1'])"
t '... then mcp clients --workspace <path> and doctor --json --offline' "$R/argv.jsonl" \
  events "$R/argv.jsonl" "e.some(x=>JSON.stringify(x.argv)===JSON.stringify(['mcp','clients','--workspace','$W1'])) && e.some(x=>JSON.stringify(x.argv)===JSON.stringify(['doctor','--json','--offline','--workspace','$W1']))"
t 'no child ever gets a trust, yes, install or update-lock flag' "$R/argv.jsonl" \
  events "$R/argv.jsonl" 'e.filter(x=>x.argv[0]!=="console").every(x=>!x.argv.some(a=>/^(-y|--yes|--trust|--update-lock|--install.*|--force)$/.test(a)))'
t 'every child runs with stdin closed (no TTY, no pipe to answer a prompt)' "$R/argv.jsonl" \
  events "$R/argv.jsonl" 'const c=e.filter(x=>x.argv[0]!=="console"); c.length>=3 && c.every(x=>x.tty===false && x.stdin!=="pipe")'
t 'no child environment carries a stored credential value' "$R/argv.jsonl" events "$R/argv.jsonl" 'e.every(x=>x.leaked===false)'
t 'step lines are ANSI-stripped' "$R/refresh.ndjson" \
  events "$R/refresh.ndjson" 'e.some(x=>x.event==="line"&&x.text.includes("coloured sync line")) && !e.some(x=>x.event==="line"&&/\u001b\[/.test(x.text))'
t 'URLs in step lines lose userinfo and token query values' "$R/refresh.ndjson" \
  events "$R/refresh.ndjson" 'const l=e.find(x=>x.event==="line"&&x.text.includes("git.example.invalid")); l && !/someone:/.test(l.text) && !/access_token=(?!<|\*|%3C)/.test(l.text)'
t 'no stored credential value survives in refresh output (stdout or stderr)' "$R/refresh.ndjson" clean "$R/refresh.ndjson" "$R/refresh.ndjson.err"

# ── refresh (untrusted workspace): fails closed, quickly ────────────────────
: > "$R/argv.jsonl"
start=$(date +%s)
api "$R/refresh2.ndjson" refresh --api 1 --name wstwo <<< '{}'
took=$(( $(date +%s) - start ))
t 'refresh of an untrusted workspace ends without waiting for a prompt' "$R/refresh2.ndjson.err" \
  eval "[[ $rc == 0 && $took -lt 90 ]] && events '$R/refresh2.ndjson' 'e.at(-1).event===\"done\" && e.at(-1).ok===false'"
t '... its sync step fails on the trust gate and the client sync is skipped' "$R/refresh2.ndjson" \
  events "$R/refresh2.ndjson" 'const st=(n)=>e.filter(x=>x.event==="step"&&x.name===n).at(-1).state; st("sync")==="failed" && st("clients")==="skipped" && e.some(x=>x.event==="line"&&x.step==="sync"&&/trust/i.test(x.text))'
G trust --show --json --workspace "$W2" > "$R/trust2.json" 2>/dev/null
t '... and records no trust for it' "$R/trust2.json" js "$R/trust2.json" '!j.recordedDigest'

# ── the bridge env gojo hands the engine ────────────────────────────────────
ALPHA_KEY=$CANARY SOME_API_TOKEN=$CANARY2 GOJO_MCP_GATEWAY_TOKEN=$CANARY2 node --input-type=module - "$B" > "$R/bridge-env.json" 2> "$R/bridge-env.err" <<'JS'
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { consoleBridgeSpec } = await import(pathToFileURL(path.join(process.argv[2], 'src/mcp/control.mjs')).href);
process.stdout.write(JSON.stringify(consoleBridgeSpec()));
JS
t 'consoleBridgeSpec: fixed argv [node, gojo.mjs] and api 1' "$R/bridge-env.err" \
  js "$R/bridge-env.json" "j.api===1 && j.argv.length===2 && /node/.test(j.argv[0]) && j.argv[1].endsWith('gojo.mjs')"
t 'the bridge env keeps the temp HOME, state, registry and client dirs' "$R/bridge-env.json" \
  js "$R/bridge-env.json" "const e=j.env; e.HOME==='$HOME' && e.GOJO_STATE_DIR==='$R/state' && e.GOJO_CONFIG_HOME==='$R/config' && e.GOJO_SECRETS_FILE==='$GOJO_SECRETS_FILE' && e.CLAUDE_CONFIG_DIR==='$CLAUDE_CONFIG_DIR' && e.CODEX_HOME==='$CODEX_HOME'"
t 'the bridge env never carries a route credential, a token variable or a stored value' "$R/bridge-env.json" \
  eval "js '$R/bridge-env.json' '!(\"ALPHA_KEY\" in j.env) && !(\"SOME_API_TOKEN\" in j.env) && !(\"GOJO_MCP_GATEWAY_TOKEN\" in j.env)' && clean '$R/bridge-env.json'"

# ── S5, Node side: consoleLaunchArgs + writeConsoleBridgeFile (security review) ─
# A clean environment (env -i) with its own temp state and a proxy URL carrying a
# password: the launch args name only the console dir and the 0600 spec file.
mkdir -p "$R/lhome"
env -i PATH="$PATH" HOME="$R/lhome" GOJO_STATE_DIR="$R/lstate" GOJO_CONFIG_HOME="$R/lconfig" GOJO_SECRETS_FILE="$R/lsecrets.json" \
  HTTPS_PROXY="$PROXY" node --input-type=module - "$B" > "$R/launch.json" 2> "$R/launch.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const m = await import(pathToFileURL(path.join(process.argv[2], 'src/mcp/control.mjs')).href);
const args = m.consoleLaunchArgs();
const target = m.consoleBridgeFile();
const dir = path.dirname(target);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(target, 'old\n'); fs.chmodSync(target, 0o644);   // a leftover from an older gojo
const before = fs.statSync(target).mode & 0o777;
m.writeConsoleBridgeFile(args);
const mode = fs.statSync(target).mode & 0o777;
const text = fs.readFileSync(target, 'utf8');
const listing = fs.readdirSync(dir).sort();
m.writeConsoleBridgeFile([]);
m.writeConsoleBridgeFile(['--console-dir', dir]);
const noop = fs.readdirSync(dir).sort().join() === listing.join() && fs.readFileSync(target, 'utf8') === text;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [e.name]);
process.stdout.write(JSON.stringify({ args, target, before, mode, spec: JSON.parse(text), listing, noop, stateFiles: walk(process.env.GOJO_STATE_DIR) }));
JS
t 'consoleLaunchArgs: exactly --console-dir <pkg>/mcp/console --console-bridge-file <state>/gateway/console-bridge.json --docs-map <state>/mcp/artifacts.json' "$R/launch.err" \
  js "$R/launch.json" "JSON.stringify(j.args)===JSON.stringify(['--console-dir','$B/mcp/console','--console-bridge-file','$R/lstate/gateway/console-bridge.json','--docs-map','$R/lstate/mcp/artifacts.json']) && j.target==='$R/lstate/gateway/console-bridge.json'"
t '... never --console-bridge-json, the proxy password, a token or an env value in the args' "$R/launch.json" \
  js "$R/launch.json" "const s=JSON.stringify(j.args); !s.includes('--console-bridge-json') && !s.includes('$PROXYPW') && !/token|proxy|HTTPS_PROXY/i.test(s)"
t 'writeConsoleBridgeFile replaces a 0644 file with a 0600 one' "$R/launch.json" js "$R/launch.json" 'j.before===0o644 && j.mode===0o600'
t '... holding the bridge spec, proxy (password included) in its env and no stored value' "$R/launch.json" \
  eval "js '$R/launch.json' 'j.spec.api===1 && j.spec.argv.length===2 && j.spec.env.HTTPS_PROXY===\"$PROXY\"' && clean '$R/lstate/gateway/console-bridge.json'"
t '... leaves no temp file behind, and without --console-bridge-file writes nothing' "$R/launch.json" \
  js "$R/launch.json" "j.listing.join()==='console-bridge.json' && j.noop && j.stateFiles.every(n=>!/tmp/i.test(n))"

# ── end to end: gojo mcp up, gojo console open, the console API, gojo mcp down ─
G console open > "$R/open0.log" 2>&1; rc=$?
t 'console open without a gateway fails and names how to start one' "$R/open0.log" \
  eval "[[ $rc != 0 ]] && grep -q 'gojo mcp up' '$R/open0.log' && grep -q 'gojo artifacts up' '$R/open0.log' && [[ ! -s '$R/opened.log' ]]"
G console url > "$R/url0.log" 2>&1; rc=$?
t 'console url prints the address and that the gateway is not running' "$R/url0.log" \
  eval "[[ $rc == 0 ]] && grep -Eq '(^|[[:space:]])$URL/\$' '$R/url0.log' && grep -q 'not running' '$R/url0.log' && ! grep -qi 'token' '$R/url0.log'"
# the proxy URL (with a password) is set for this launch only: it must reach the
# bridge spec file and never the engine's or the opener's argv
(cd "$W1" && HTTPS_PROXY="$PROXY" NO_PROXY=127.0.0.1,localhost G mcp up < /dev/null > "$R/up.log" 2>&1); rc=$?
t 'gojo mcp up starts the gateway with the console' "$R/up.log" \
  eval "[[ $rc == 0 ]] && curl -s --max-time 10 -H \"Authorization: Bearer \$(cat '$GOJO_MCP_TOKEN_FILE')\" '$URL/' | node -e 'const j=JSON.parse(require(\"fs\").readFileSync(0,\"utf8\"));process.exit(j.features&&j.features.console===true&&j.console===\"/\"?0:1)'"
rm -f "$R/opened.log"
G console open > "$R/open.log" 2>&1; rc=$?
LOGIN=$(head -1 "$R/opened.log" 2>/dev/null)
t 'console open opens /_console/login?code=... in the browser' "$R/open.log" \
  eval "[[ $rc == 0 && \$(wc -l < '$R/opened.log') -eq 1 ]] && [[ '$LOGIN' == '$URL/_console/login?code='* ]]"
CODE=${LOGIN#*code=}
TOKEN=$(cat "$GOJO_MCP_TOKEN_FILE" 2>/dev/null)
t 'console open prints only the clean URL: no code, no token' "$R/open.log" \
  eval "grep -Fq '$URL/' '$R/open.log' && ! grep -Fq -- '${CODE:-NO-CODE}' '$R/open.log' && ! grep -Fq -- '${TOKEN:-NO-TOKEN}' '$R/open.log'"
# (f)/(h): what `ps` shows. The opener's argv may hold the one-time code (R1, an
# accepted residual) but never the gateway token or a proxy credential; the
# engine's argv holds none of them and names the 0600 spec file.
t "the opener's argv: the one-time link only, no gateway token, no proxy credential" "$R/opened.log" \
  eval "[[ -n '$TOKEN' ]] && ! grep -Fq -- '$TOKEN' '$R/opened.log' && ! grep -Fq -- '$PROXYPW' '$R/opened.log' && clean '$R/opened.log'"
ps -ww -o args= -p "$(gw_pid)" > "$R/gw-argv.txt" 2>&1
t "the engine's argv: --console-bridge-file <state>/gateway/console-bridge.json, never --console-bridge-json" "$R/gw-argv.txt" \
  eval "grep -q 'engine.py --serve' '$R/gw-argv.txt' && grep -Fq -- '--console-bridge-file $R/state/gateway/console-bridge.json' '$R/gw-argv.txt' && ! grep -Fq -- '--console-bridge-json' '$R/gw-argv.txt'"
t "... and no gateway token, login code, proxy credential or stored value" "$R/gw-argv.txt" \
  eval "! grep -Fq -- '$TOKEN' '$R/gw-argv.txt' && ! grep -Fq -- '${CODE:-NO-CODE}' '$R/gw-argv.txt' && ! grep -Fq -- '$PROXYPW' '$R/gw-argv.txt' && clean '$R/gw-argv.txt'"
t 'the bridge spec file gojo wrote is 0600 and carries the proxy for the bridge' "" \
  eval "python3 -I -c 'import os,stat,sys; sys.exit(0 if stat.S_IMODE(os.stat(sys.argv[1]).st_mode)==0o600 else 1)' '$R/state/gateway/console-bridge.json' && grep -Fq -- '$PROXYPW' '$R/state/gateway/console-bridge.json' && clean '$R/state/gateway/console-bridge.json'"
curl -s -D "$R/login.h" -o "$R/login.html" --max-time 10 "$LOGIN"
SID=$(sed -n 's/^[Ss]et-[Cc]ookie: gojo_console=\([^;]*\).*/\1/p' "$R/login.h" | tr -d '\r' | head -1)
# The sign-in page (200, script-free) carries the CSRF token once, in the meta refresh fragment.
CSRF=$(sed -n 's/.*<meta http-equiv="refresh" content="0;url=\/#csrf=\([A-Za-z0-9_-]*\)">.*/\1/p' "$R/login.html" | head -1)
t 'the code signs the browser in (200 sign-in page + session cookie)' "$R/login.h" \
  eval "grep -q '^HTTP/1.1 200' '$R/login.h' && [[ -n '$SID' ]] && ! grep -qi '<script' '$R/login.html'"
t 'the code is single use' "" eval "[[ \$(code '$LOGIN') != 200 ]]"
CK=(-H "Cookie: gojo_console=$SID")
t 'the sign-in page hands out the CSRF token; the session API never does' "$R/login.html" \
  eval "[[ -n '$CSRF' ]] && ! curl -s --max-time 10 \"\${CK[@]}\" '$URL/_console/api/v1/session' | grep -Fq -- '$CSRF'"
WH=("${CK[@]}" -H 'Content-Type: application/json' -H "X-Gojo-CSRF: $CSRF" -H 'X-Requested-With: gojo-console' -H "Origin: $URL" -H 'Sec-Fetch-Site: same-origin')
curl -s --max-time 30 "${CK[@]}" "$URL/_console/api/v1/overview" > "$R/e2e-overview.json"
t 'GET overview through the real bridge: registry, live gateway and artifacts blocks' "$R/e2e-overview.json" \
  js "$R/e2e-overview.json" "j.schema===1 && j.workspaces.map(w=>w.name).join()==='wsone,wstwo,gone' && j.workspaces[0].serving===true && j.gateway.running===true && j.gateway.port===$PORT && typeof j.artifacts.mounted==='boolean'"
curl -s --max-time 30 "${CK[@]}" "$URL/_console/api/v1/workspaces/wsone" > "$R/e2e-ws.json"
t 'GET workspaces/wsone through the real bridge' "$R/e2e-ws.json" js "$R/e2e-ws.json" "j.schema===1 && j.workspace.name==='wsone' && JSON.stringify(j.mcp.servers.map(s=>[s.name,s.needed]).sort())==='[[\"alpha\",true],[\"beta\",true],[\"gamma\",false]]' && Object.values(j.mcp.servers.find(s=>s.name==='gamma').enabled).every(v=>v===false)"
curl -s --max-time 60 "${WH[@]}" -d '{"enabled":false}' "$URL/_console/api/v1/workspaces/wsone/mcp/beta/clients/codex" > "$R/e2e-toggle.json"
t 'POST a client toggle through the console writes domain.local.json' "$R/e2e-toggle.json" \
  eval "js '$R/e2e-toggle.json' 'j.server===\"beta\" && j.client===\"codex\" && j.enabled===false' && js '$W1/domain.local.json' 'j.mcp.clients.codex.disabled.includes(\"beta\")'"
curl -s --max-time 130 "${WH[@]}" -d '{}' "$URL/_console/api/v1/workspaces/wsone/doctor" > "$R/e2e-doctor.json"
t 'POST doctor through the console returns {schema:1, doctor:{...}}' "$R/e2e-doctor.json" js "$R/e2e-doctor.json" 'j.schema===1 && typeof j.doctor.ok==="boolean" && Array.isArray(j.doctor.checks) && j.doctor.ran_at'
curl -s --max-time 30 "${WH[@]}" -d '{}' "$URL/_console/api/v1/workspaces/wsone/refresh" > "$R/e2e-job.json"
JOB=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).job.id)}catch{}' "$R/e2e-job.json")
for _ in $(seq 1 120); do
  curl -s --max-time 10 "${CK[@]}" "$URL/_console/api/v1/jobs/$JOB" > "$R/e2e-jobstate.json"
  js "$R/e2e-jobstate.json" '["succeeded","failed"].includes(j.job.state)' 2>/dev/null && break; sleep 0.5
done
t 'a refresh job through the console finishes with sync, clients and doctor steps' "$R/e2e-jobstate.json" \
  js "$R/e2e-jobstate.json" 'j.job.state==="succeeded" && j.job.steps.map(s=>s.name).join()==="sync,clients,doctor" && j.job.steps.every(s=>s.state==="ok") && j.job.doctor && j.job.finished_at'
t 'no console response carries a credential, the proxy password or the gateway token' "" \
  eval "clean '$R'/e2e-*.json && ! grep -Fq -- '${TOKEN:-NO-TOKEN}' '$R'/e2e-*.json && ! grep -Fq -- '$PROXYPW' '$R'/e2e-*.json"
G mcp down > "$R/down.log" 2>&1
t 'gojo mcp down ends the console with the gateway' "$R/down.log" eval "[[ \$(code \"\${CK[@]}\" '$URL/_console/api/v1/session') == 000 ]]"

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) console-bridge checks failed"; exit 1; fi
echo "PASS: $pass console-bridge tests"
