#!/bin/bash
set -euo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
started=0
trap 'if [[ $started == 1 ]]; then G mcp down >/dev/null 2>&1; fi; { r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle; mkdir -p "$B" "$R/home"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
export HOME="$R/home" GOJO_WORKSPACE="$R/workspace" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
GOJO_MCP_PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); port=s.getsockname()[1]; s.close()
 if port != 3100:
  print(port); break')
PROFILE_NAME=client-test; export GOJO_MCP_PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$GOJO_MCP_PORT" XDG_CONFIG_HOME="$HOME/.config"
unset GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE
P="$GOJO_WORKSPACE/.gojo/profiles/$PROFILE_NAME"
mkdir -p "$P" "$HOME/.cursor"
case $(uname -s) in
  Darwin) D="$HOME/Library/Application Support/Claude/claude_desktop_config.json" ;;
  *) D="$HOME/.config/Claude/claude_desktop_config.json" ;;
esac
C="$HOME/.cursor/mcp.json"; K="$GOJO_WORKSPACE/.mcp.json"; X="$HOME/.codex/config.toml"
mkdir -p "$(dirname "$D")" "$(dirname "$X")"
cat > "$P/gojo.json" <<'JSON'
{"schemaVersion":1,"name":"client-test","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}
JSON
cat > "$P/mcp-catalog.json" <<'JSON'
{"servers":{"selected":{"url":"http://example.invalid/mcp","requiredEnv":["TEST_SECRET"]},"extra":{"url":"http://example.invalid/mcp"},"disabled":{"profile":true}}}
JSON
printf '%s\n' '{"profile":"client-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["selected"]}}' > "$GOJO_WORKSPACE/domain.json"
printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential"}' > "$GOJO_SECRETS_FILE"
printf '%s\n' '{"unrelated":true,"mcpServers":{"manual":{"url":"https://example.invalid/manual"}}}' > "$C"
cat > "$X" <<'TOML'
# Preserve this comment and unrelated Codex configuration.
model = "example-model"
[mcp_servers.manual]
command = "manual-server"
[profiles.review]
model = "review-model"
TOML
git -C "$GOJO_WORKSPACE" init -q
G() { node "$B/gojo.mjs" "$@"; }
# The fixture edits what the workspace runs; record trust before each gated command.
SUM() { if [[ -f $1 ]]; then shasum "$1" | cut -d" " -f1; else echo missing; fi; }
trust_ws() { G trust --workspace "$GOJO_WORKSPACE" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; exit 1; }; }
cd "$R"
G setup -y --trust > "$R/setup.log" 2>&1 || { cat "$R/setup.log"; exit 1; }
python3 -I - "$K" "$C" "$D" "$X" <<'PY'
import json, os, shlex, subprocess, sys, tomllib
from pathlib import Path
code, cursor, desktop = [json.loads(Path(f).read_text()) for f in sys.argv[1:4]]
codex_text = Path(sys.argv[4]).read_text()
codex = tomllib.loads(codex_text)
base = os.environ['GOJO_MCP_GATEWAY']
token_path = Path(os.environ['GOJO_MCP_TOKEN_FILE'])
token = token_path.read_text().strip()
assert token_path.is_absolute()
entry = code['mcpServers']['selected']
# 0.39.0: every client, Claude Code included, gets the profile URL /profile/<profile>/mcp/<name>.
profile_url = f'{base}/profile/client-test/mcp/selected'
assert entry['type'] == 'http' and entry['url'] == profile_url, entry
helper = shlex.split(entry['headersHelper'])
assert str(token_path) in helper and token not in str(code)
assert 'headers' not in entry
helper_env = {'PATH': os.environ['PATH'], 'HOME': os.environ['HOME'], 'LANG': 'C'}
result = subprocess.run(helper, env=helper_env, capture_output=True, text=True, timeout=10)
assert result.returncode == 0, result.stderr
headers = json.loads(result.stdout)
assert headers == {'Authorization': f'Bearer {token}'}
assert all(type(key) is str and type(value) is str for key, value in headers.items())
assert cursor['unrelated'] is True
assert cursor['mcpServers']['manual']['url'] == 'https://example.invalid/manual'
assert cursor['mcpServers']['selected'] == {'url': profile_url, 'headers': {'Authorization': f'Bearer {token}'}}
assert 'mcpServers' in desktop, desktop
assert desktop['mcpServers']['selected']['args'][-1] == profile_url
assert 'mcp-remote@0.17.4' in desktop['mcpServers']['selected']['args']
assert codex['mcp_servers']['selected'] == {'url': profile_url, 'bearer_token_env_var': 'GOJO_MCP_GATEWAY_TOKEN'}
assert codex['mcp_servers']['manual'] == {'command': 'manual-server'}
assert codex['model'] == 'example-model' and codex['profiles']['review']['model'] == 'review-model'
assert '# Preserve this comment' in codex_text and token not in codex_text
assert token not in json.dumps(code)
assert all('extra' not in x['mcpServers'] and 'marker-not-a-real-credential' not in str(x) for x in (code, cursor, desktop))
assert 'extra' not in codex['mcp_servers'] and 'marker-not-a-real-credential' not in codex_text
PY
git -C "$GOJO_WORKSPACE" check-ignore -q .mcp.json
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
echo 'ok 1 - setup registers only declared routes, preserves unrelated settings, and does not launch the gateway'
G mcp clients > "$R/clients.log"
[[ $(grep -c '(0 added)' "$R/clients.log") == 4 ]]
echo 'ok 2 - explicit client sync is idempotent'
G trust --revoke --workspace "$GOJO_WORKSPACE" > "$R/revoke.log" 2>&1 || { cat "$R/revoke.log"; exit 1; }
DJ_SUM=$(SUM "$GOJO_WORKSPACE/domain.json")
if G add-mcp extra --no-start > "$R/add-untrusted.log" 2>&1 < /dev/null; then echo 'add-mcp ran on an untrusted workspace' >&2; exit 1; fi
grep -Fq 'is not trusted' "$R/add-untrusted.log" && [[ $(SUM "$GOJO_WORKSPACE/domain.json") == "$DJ_SUM" ]]
echo 'ok 3a - add-mcp refuses an untrusted workspace before writing domain.json'
trust_ws
G add-mcp extra --no-start > "$R/add.log" 2>&1 || { cat "$R/add.log"; exit 1; }
for f in "$C" "$K" "$D" "$X"; do grep -Fq "\"$GOJO_MCP_GATEWAY/profile/$PROFILE_NAME/mcp/extra\"" "$f"; done
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
echo 'ok 3 - add-mcp --no-start registers the route in all clients without launching'
started=1
trust_ws
G mcp up > "$R/up.log" 2>&1 || { cat "$R/up.log"; exit 1; }
# Simulate a new client config while the gateway stays running.
printf '%s\n' '{}' > "$C"
trust_ws
G mcp up > "$R/up-again.log" 2>&1 || { cat "$R/up-again.log"; exit 1; }
grep -Fq '(already up)' "$R/up-again.log"
grep -Fq "\"$GOJO_MCP_GATEWAY/profile/$PROFILE_NAME/mcp/selected\"" "$C"
RUN_PID=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$R/state/mcp/logs/custom-mcps.pid")
G mcp clients > "$R/clients-running.log"
[[ $(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$R/state/mcp/logs/custom-mcps.pid") == "$RUN_PID" ]]
G mcp down > "$R/down.log" 2>&1 || { cat "$R/down.log"; exit 1; }
started=0
echo 'ok 4 - mcp up and explicit client sync register clients without restarting the fixture gateway'
printf '%s\n' '{"preferences":{"orgRestrictions":{"off":["local_mcp"]}},"mcpServers":{}}' > "$D"
cp "$D" "$R/managed.json"
G mcp clients > "$R/managed.log"
grep -Fq 'organization policy disables local MCPs' "$R/managed.log"
cmp "$D" "$R/managed.json"
echo 'ok 5 - managed Desktop policy is reported and its config is untouched'
printf '%s\n' '{"mcpServers":{"selected":{"url":"https://example.invalid/manual"}}}' > "$C"
printf '%s\n' 'invalid JSON' > "$K"
cat > "$X" <<'TOML'
model = "example-model"
[mcp_servers.selected]
url = "https://example.invalid/manual"
TOML
cp "$X" "$R/codex-conflict.toml"
if G mcp clients > "$R/conflict.log"; then echo 'expected partial failure' >&2; exit 1; fi
grep -Fq 'kept conflicting entries: selected' "$R/conflict.log"
grep -Fq 'Codex: kept conflicting entries: selected' "$R/conflict.log"
grep -Fq 'https://example.invalid/manual' "$C"
grep -Fxq 'invalid JSON' "$K"
python3 -I -c 'import sys,tomllib; d=tomllib.load(open(sys.argv[1],"rb")); assert d["model"]=="example-model" and d["mcp_servers"]["selected"]["url"]=="https://example.invalid/manual" and "extra" in d["mcp_servers"]' "$X"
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
# ── per-machine connector selection (domain.local.json mcp.servers) ──────────
# Fresh baseline: the shared domain declares three routes, one of which needs a
# credential that is deliberately not set, and no client file exists yet.
git -C "$GOJO_WORKSPACE" rm -q --cached -f .mcp.json
L="$GOJO_WORKSPACE/domain.local.json"; DJ="$GOJO_WORKSPACE/domain.json"
printf '%s\n' '{"servers":{"selected":{"url":"http://example.invalid/mcp","requiredEnv":["TEST_SECRET"]},"extra":{"url":"http://example.invalid/mcp"},"needy":{"url":"http://example.invalid/mcp","requiredEnv":["NEEDY_SECRET"]},"disabled":{"profile":true}}}' > "$P/mcp-catalog.json"
SHARED='{"schemaVersion":1,"profile":"client-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["selected","extra","needy"]}}'
printf '%s\n' "$SHARED" > "$DJ"
reset_clients() { rm -f "$K" "$C" "$L"; printf '%s\n' '{"mcpServers":{}}' > "$D"; printf '%s\n' 'model = "example-model"' > "$X"; }
routes_in() {
  python3 -I -c 'import json,sys,os,tomllib; f=sys.argv[1]; d=(tomllib.load(open(f,"rb")) if f.endswith(".toml") else json.load(open(f))) if os.path.exists(f) else {}; print(",".join(sorted(d.get("mcp_servers" if f.endswith(".toml") else "mcpServers",{}))))' "$1"
}
gateway_routes() {
  python3 -I -c 'import json,os,sys,urllib.request; from pathlib import Path; token=Path(os.environ["GOJO_MCP_TOKEN_FILE"]).read_text().strip(); req=urllib.request.Request(sys.argv[1]+"/",headers={"Authorization":"Bearer "+token}); print(",".join(json.load(urllib.request.urlopen(req,timeout=10))["servers"]))' "$GOJO_MCP_GATEWAY"
}
reset_clients
printf '%s\n' '{"worktrees":{"root":"/machine/only"},"mcp":{"servers":["selected"]}}' > "$L"
G mcp clients > "$R/local-clients.log"
[[ $(routes_in "$K") == selected && $(routes_in "$C") == selected && $(routes_in "$D") == selected && $(routes_in "$X") == selected ]]
echo 'ok 9 - a local selection registers only its subset in every client'
G mcps needed > "$R/local-needed.log"
grep -Eq '^ *selected ' "$R/local-needed.log"
! grep -Eq '^ *(extra|needy) ' "$R/local-needed.log"
G mcps > "$R/local-all.log"
head -1 "$R/local-all.log" | grep -Fq ' 1 needed by this workspace'
! grep -E '^ *(extra|needy) ' "$R/local-all.log" | grep -Fq NEEDED
[[ $(cat "$DJ") == "$SHARED" ]]
echo 'ok 10 - mcps marks only the local subset as needed and the shared domain.json is untouched'
# Doctor judges the selection, not the shared declaration: "needy" has no
# credential and would FAIL if it were still considered needed.
printf '%s\n' '{"schemaVersion":1,"profile":"client-test","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["selected","extra","needy"]}}' > "$DJ"
printf '%s\n' '{"mcp":{"servers":["selected"]}}' > "$L"
G doctor > "$R/local-doctor.log" 2>&1 || true
printf '%s\n' "$SHARED" > "$DJ"
grep -Fq 'needed MCP selected' "$R/local-doctor.log"
! grep -Eq 'needed MCP (extra|needy)' "$R/local-doctor.log"
echo 'ok 11 - doctor marks only the local subset as needed'
reset_clients
printf '%s\n' '{"mcp":{"servers":["selected"]}}' > "$L"
started=1
trust_ws
G mcp up > "$R/local-up.log" 2>&1 || { cat "$R/local-up.log"; exit 1; }
[[ $(gateway_routes) == selected ]]
# P3 positive control: mcp check still accepts several route names (the
# handshake itself 502s here because the upstream is example.invalid; the
# control is that both names reach the check, not the arity error).
rc=0; G mcp check selected selected > "$R/check-two.log" 2>&1 || rc=$?
[[ $rc -eq 1 ]] && grep -q 'handshake check (2 server(s))' "$R/check-two.log" && [[ $(grep -c '^ *FAIL selected' "$R/check-two.log") == 2 ]] && ! grep -q 'unexpected argument' "$R/check-two.log" \
  && echo 'ok 12b - mcp check still accepts several route names' || { cat "$R/check-two.log"; exit 1; }
G mcp down > "$R/local-down.log" 2>&1 || { cat "$R/local-down.log"; exit 1; }
started=0
echo 'ok 12 - the gateway serves only the local subset'
# An empty local selection disables MCP on this machine: nothing registered,
# nothing needed, and the gateway never falls back to the whole catalog.
reset_clients
printf '%s\n' '{"mcp":{"servers":[]}}' > "$L"
G mcp clients > "$R/empty-clients.log"
grep -Fq 'no MCPs declared by the workspace' "$R/empty-clients.log"
[[ $(routes_in "$K") == "" && $(routes_in "$C") == "" && $(routes_in "$D") == "" && $(routes_in "$X") == "" ]]
G mcps needed > "$R/empty-needed.log"
head -1 "$R/empty-needed.log" | grep -Fq ' 0 needed'
trust_ws
G mcp up > "$R/empty-up.log" 2>&1 || { cat "$R/empty-up.log"; exit 1; }
grep -Fq 'selects no MCP servers' "$R/empty-up.log"
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
echo 'ok 13 - an empty local selection disables MCP on this machine'
# Interactive init with a TTY asks first and registers only the chosen routes.
rm -f "$L"
reset_clients
printf '%s\n' '{"schemaVersion":1,"profile":"client-test","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["selected","extra","needy"]}}' > "$DJ"
if command -v expect >/dev/null 2>&1; then
  trust_ws; started=1
  expect -c "set timeout 20; log_file -noappend $R/init-prompt.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE --no-plugins; expect \"Enable on this machine\"; send \"selected\r\"; expect eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/init-prompt.log"; exit 1; }
  grep -Fq 'declares 3 MCP connectors' "$R/init-prompt.log"
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d=={"mcp":{"servers":["selected"]}}, d' "$L"
  [[ $(routes_in "$K") == selected && $(routes_in "$C") == selected && $(routes_in "$D") == selected && $(routes_in "$X") == selected ]]
  [[ $(gateway_routes) == selected ]]
  python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["mcp"]["servers"]==["selected","extra","needy"]' "$DJ"
  G mcp down > /dev/null 2>&1; started=0
  echo 'ok 14 - interactive init asks which connectors to enable before the first sync and registers only those'
  # A second run keeps the stored choice instead of asking again.
  trust_ws; started=1
  expect -c "set timeout 20; log_file -noappend $R/init-again.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE --no-plugins; expect eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/init-again.log"; exit 1; }
  ! grep -Fq 'Enable on this machine' "$R/init-again.log"
  G mcp down > /dev/null 2>&1; started=0
  echo 'ok 15 - an existing local selection is not asked about again'
else
  echo 'skip - interactive connector prompt test needs expect(1)'
fi
# Non-interactive flows (-y, no TTY) keep the shared selection and write no local file.
rm -f "$L"; reset_clients
printf '%s\n' "$SHARED" > "$DJ"
trust_ws
G init "$GOJO_WORKSPACE" -y --no-plugins --update-lock > "$R/init-y.log" 2>&1 < /dev/null || { cat "$R/init-y.log"; exit 1; }
[[ ! -e "$L" ]]
G mcp clients > "$R/init-y-clients.log" 2>&1 < /dev/null || true
[[ $(routes_in "$K") == extra,needy,selected ]] || { echo "shared selection not kept: $(routes_in "$K")" >&2; cat "$R/init-y-clients.log"; exit 1; }
echo 'ok 16 - non-interactive init keeps the shared selection and writes no domain.local.json'
if command -v expect >/dev/null 2>&1; then
  # -y must win over a TTY too: no question, shared selection kept.
  rm -f "$L"; reset_clients
  expect -c "set timeout 20; log_file -noappend $R/init-y-tty.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE -y --no-plugins --update-lock; expect -regexp \"Enable on this machine\" {exit 7} timeout {exit 8} eof {}; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/init-y-tty.log"; exit 1; }
  ! grep -Fq 'Enable on this machine' "$R/init-y-tty.log"
  [[ ! -e "$L" ]]
  echo 'ok 16b - init -y never prompts for connectors, even on a TTY'
fi
# gojo mcp use
printf '%s\n' '{"worktrees":{"root":"/machine/only"}}' > "$L"
G mcp use selected > "$R/use1.log" < /dev/null
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d=={"worktrees":{"root":"/machine/only"},"mcp":{"servers":["selected"]}}, d' "$L"
[[ $(cat "$DJ") == "$SHARED" ]]
echo 'ok 17 - mcp use writes the selection and merges the other machine overrides'
cp "$L" "$R/before-unknown.json"
if G mcp use selected nope-route > "$R/use-bad.log" 2>&1 < /dev/null; then echo 'expected unknown route failure' >&2; exit 1; fi
grep -Fq 'unknown MCP route: nope-route' "$R/use-bad.log"
if G mcp use --all selected > "$R/use-mix.log" 2>&1 < /dev/null; then echo 'expected flag/name conflict' >&2; exit 1; fi
if G mcp use --all --none > "$R/use-mix2.log" 2>&1 < /dev/null; then echo 'expected flag conflict' >&2; exit 1; fi
if G mcp use > "$R/use-bare.log" 2>&1 < /dev/null; then echo 'expected TTY requirement' >&2; exit 1; fi
cmp "$L" "$R/before-unknown.json"
echo 'ok 18 - unknown routes, conflicting flags and a bare non-TTY run fail without writing'
G mcp use --declared > /dev/null < /dev/null
python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))["mcp"]["servers"]==["extra","needy","selected"]' "$L"
G mcp use --none > /dev/null < /dev/null
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["mcp"]["servers"]==[] and d["worktrees"]["root"]=="/machine/only", d' "$L"
G mcp use --reset > /dev/null < /dev/null
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d=={"worktrees":{"root":"/machine/only"}}, d' "$L"
printf '%s\n' '{"mcp":{"servers":["selected"]}}' > "$L"
G mcp use --reset > /dev/null < /dev/null
python3 -I -c 'import json,sys,os; f=sys.argv[1]; assert (not os.path.exists(f)) or json.load(open(f))=={}' "$L"
echo 'ok 19 - --declared, --none and --reset select the declared set, nothing, or the shared default'
# Chosen routes with missing credentials are reported with add-mcp suggestions.
G mcp use needy selected > "$R/use-missing.log" < /dev/null
grep -Fq 'missing credentials for needy: NEEDY_SECRET (run gojo add-mcp needy)' "$R/use-missing.log"
! grep -Fq 'missing credentials for selected' "$R/use-missing.log"
echo 'ok 20 - missing credentials are reported with an add-mcp suggestion'
# P3: `mcp clients status` is a stray argument, not a status call; configs stay byte-identical.
G mcp clients > "$R/clients-refresh.log" 2>&1
K_SUM=$(SUM "$K"); C_SUM=$(SUM "$C"); D_SUM=$(SUM "$D"); X_SUM=$(SUM "$X")
G mcp clients status > "$R/clients-status.out" 2> "$R/clients-status.err" && exit 1
grep -Fq "unexpected argument 'status' for gojo mcp clients; use gojo mcp status (read-only) to check the gateway" "$R/clients-status.err"
! grep -q '==> workspace:' "$R/clients-status.err"
[[ $(SUM "$K") == "$K_SUM" && $(SUM "$C") == "$C_SUM" && $(SUM "$D") == "$D_SUM" && $(SUM "$X") == "$X_SUM" ]]
echo 'ok 21 - mcp clients status is rejected with a pointer to mcp status and leaves every client config untouched'

# TEMPORARY gate (removed by window C1): per-route package status is not integrated yet.
if G doctor --help 2>&1 | grep -q -- '--offline'; then
  # Read-only package status depends on selected routes, not the whole catalog.
  SW="$R/status-workspace"; SP="$SW/.gojo/profiles/status-test"
  mkdir -p "$SP"
  printf '%s\n' '{"schemaVersion":1,"name":"status-test","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$SP/gojo.json"
  printf '%s\n' '{"servers":{"http":{"url":"http://example.invalid/mcp"},"stdio":{"command":["mcp-servers/demo/server.js"]}}}' > "$SP/mcp-catalog.json"
  printf '%s\n' '{"schemaVersion":1,"profile":"status-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$SW/domain.json"
  K_SUM=$(SUM "$K"); C_SUM=$(SUM "$C"); D_SUM=$(SUM "$D"); X_SUM=$(SUM "$X")
  G mcp status --workspace "$SW" > "$R/status-zero.log" 2>&1 || { cat "$R/status-zero.log"; exit 1; }
  grep -Fq 'packages: not needed (0 selected routes)' "$R/status-zero.log"
  ! grep -Fq 'packages: MISSING' "$R/status-zero.log"
  echo 'ok 22 - zero selected routes need no stdio package diagnostic'
  printf '%s\n' '{"schemaVersion":1,"profile":"status-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["http"]}}' > "$SW/domain.json"
  G mcp status --workspace "$SW" > "$R/status-http.log" 2>&1 || { cat "$R/status-http.log"; exit 1; }
  grep -Fq 'packages: not needed (no selected route uses mcp-servers)' "$R/status-http.log"
  ! grep -Fq 'packages: MISSING' "$R/status-http.log"
  echo 'ok 23 - an HTTP-only selection needs no stdio package diagnostic even beside a stdio catalog route'
  printf '%s\n' '{"schemaVersion":1,"profile":"status-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["stdio"]}}' > "$SW/domain.json"
  G mcp status --workspace "$SW" > "$R/status-stdio.log" 2>&1 || { cat "$R/status-stdio.log"; exit 1; }
  grep -Fq 'packages: MISSING (set GOJO_MCP_PACKAGES) - stdio routes may fail' "$R/status-stdio.log"
  [[ $(SUM "$K") == "$K_SUM" && $(SUM "$C") == "$C_SUM" && $(SUM "$D") == "$D_SUM" && $(SUM "$X") == "$X_SUM" ]]
  [[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]]
  echo 'ok 24 - selected mcp-servers stdio retains MISSING/remedy and status never writes clients or starts a gateway'
fi
# ── interactive credential entry for the selected routes ──────────────────────
# Every expect below has its own timeout: a surprise prompt must fail the test,
# never hang the suite.
if command -v expect >/dev/null 2>&1; then
  cred_setup() {
    printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential"}' > "$GOJO_SECRETS_FILE"
    reset_clients
    printf '%s\n' '{"schemaVersion":1,"profile":"client-test","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["selected","extra","needy"]}}' > "$DJ"
    trust_ws; started=1
  }
  cred_setup
  expect -c "set timeout 30; log_file -noappend $R/cred1.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE --no-plugins --update-lock; expect -timeout 30 \"Enable on this machine\" {send \"needy,selected\\r\"} timeout {exit 9}; expect -timeout 30 \"needy NEEDY_SECRET (input hidden\" {send \"topsecret-value\\r\"} timeout {exit 8}; expect -timeout 60 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/cred1.log"; exit 1; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["NEEDY_SECRET"]=="topsecret-value", d' "$GOJO_SECRETS_FILE"
  ! grep -Fq 'topsecret-value' "$R/cred1.log"
  grep -Fq 'stored 1 credential' "$R/cred1.log"
  echo 'ok 25 - init offers missing credentials, hides the value and stores it in the local credential store'

  cred_setup
  expect -c "set timeout 30; log_file -noappend $R/cred2.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE --no-plugins --update-lock; expect -timeout 30 \"Enable on this machine\" {send \"needy,selected\\r\"} timeout {exit 9}; expect -timeout 30 \"needy NEEDY_SECRET (input hidden\" {send \"\\r\"} timeout {exit 8}; expect -timeout 30 \"Leave the unconfigured\" {send \"y\\r\"} timeout {exit 7}; expect -timeout 60 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/cred2.log"; exit 1; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert "NEEDY_SECRET" not in d, d' "$GOJO_SECRETS_FILE"
  grep -Fq 'no credentials entered' "$R/cred2.log"
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["mcp"]["servers"]==["selected"], d' "$L"
  echo 'ok 26 - a blank answer skips the credential, and yes leaves the unconfigured route out of the workspace'

  cred_setup
  expect -c "set timeout 30; log_file -noappend $R/cred3.log; spawn node $B/gojo.mjs mcp use needy selected; expect -timeout 30 \"needy NEEDY_SECRET (input hidden\" {send \"another-secret\\r\"} timeout {exit 8}; expect -timeout 30 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/cred3.log"; exit 1; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["NEEDY_SECRET"]=="another-secret", d' "$GOJO_SECRETS_FILE"
  ! grep -Fq 'another-secret' "$R/cred3.log"
  echo 'ok 27 - mcp use offers the same hidden credential entry'

  printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential"}' > "$GOJO_SECRETS_FILE"
  reset_clients
  printf '%s\n' '{"mcp":{"servers":["needy","selected"]}}' > "$L"
  trust_ws; started=1
  # This case is about credential entry, not the separate plugin consent prompt.
  expect -c "set timeout 60; log_file -noappend $R/cred4.log; spawn node $B/gojo.mjs setup --trust --no-plugins; expect -timeout 60 \"needy NEEDY_SECRET (input hidden\" {send \"setup-secret\\r\"} timeout {exit 8}; expect -timeout 90 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/cred4.log"; exit 1; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["NEEDY_SECRET"]=="setup-secret", d' "$GOJO_SECRETS_FILE"
  echo 'ok 28 - gojo setup offers missing credentials before registering clients'

  printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential"}' > "$GOJO_SECRETS_FILE"
else
  ok 'interactive credential entry (expect not installed)'
fi
  cred_setup
  expect -c "set timeout 30; log_file -noappend $R/cred5.log; spawn node $B/gojo.mjs init $GOJO_WORKSPACE --no-plugins --update-lock; expect -timeout 30 \"Enable on this machine\" {send \"needy,selected\\r\"} timeout {exit 9}; expect -timeout 30 \"needy NEEDY_SECRET (input hidden\" {send \"\\r\"} timeout {exit 8}; expect -timeout 30 \"Leave the unconfigured\" {send \"\\r\"} timeout {exit 7}; expect -timeout 60 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/cred5.log"; exit 1; }
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["mcp"]["servers"]==["needy","selected"], d' "$L"
  echo 'ok 29b - answering no keeps the unconfigured routes selected (the default)'

G mcp use needy selected > "$R/cred-nontty.log" 2>&1 < /dev/null
! grep -Fq 'input hidden' "$R/cred-nontty.log" && grep -Fq 'missing credentials for needy' "$R/cred-nontty.log"
echo 'ok 29 - without a terminal nothing is prompted; the add-mcp hint remains'

# ── combined gateway manifest ────────────────────────────────────────────────
# Routes that carry literal credentials must never leak them into the manifest.
cat > "$P/mcp-catalog.json" <<'JSON'
{"servers":{
 "selected":{"url":"http://example.invalid/mcp","requiredEnv":["TEST_SECRET"]},
 "extra":{"url":"http://example.invalid/mcp"},
 "leakyurl":{"url":"https://user:manifest-secret-value@example.invalid/mcp?access_token=manifest-secret-value"},
 "leakystdio":{"command":["node","server.js","--token","manifest-secret-value","PLAIN=manifest-secret-value","--api-key=manifest-secret-value"],"env":{"LEAK_TOKEN":"manifest-secret-value"},"requiredEnv":["NEEDY_SECRET","MISSING_SECRET"]}
}}
JSON
printf '%s\n' '{"mcp":{"servers":["selected"]}}' > "$L"
printf '%s\n' '{"TEST_SECRET":"marker-not-a-real-credential","NEEDY_SECRET":"manifest-secret-value"}' > "$GOJO_SECRETS_FILE"
G mcp manifest --all > "$R/manifest.json" 2> "$R/manifest.err" || { cat "$R/manifest.err"; exit 1; }
python3 -I - "$R/manifest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
assert m['schemaVersion'] == 1 and m['fingerprint'], m.keys()
by = {s['name']: s for s in m['servers']}
assert set(by) == {'selected', 'extra', 'leakyurl', 'leakystdio'}, by.keys()
assert by['selected']['enabled'] is True and by['extra']['enabled'] is False
assert by['selected']['configured'] is True and by['selected']['requiredEnv'] == ['TEST_SECRET']
assert by['leakystdio']['kind'] == 'stdio' and by['leakystdio']['source'] == 'profile'
assert by['leakystdio']['requiredEnv'] == ['NEEDY_SECRET', 'MISSING_SECRET']
assert by['leakystdio']['configured'] is False and by['leakystdio']['env'] == ['LEAK_TOKEN']
assert by['leakystdio']['command'] == ['node', 'server.js', '--token', '<redacted>', 'PLAIN=<redacted>', '--api-key=<redacted>'], by['leakystdio']['command']
assert 'manifest-secret-value' not in by['leakyurl']['url'] and 'redacted' in by['leakyurl']['url'], by['leakyurl']['url']
PY
echo 'ok 30 - mcp manifest --all lists every route with kind, required variable names, enabled and configured'
! grep -Fq 'manifest-secret-value' "$R/manifest.json" && ! grep -Fq 'marker-not-a-real-credential' "$R/manifest.json"
echo 'ok 31 - no credential value reaches the manifest (URL userinfo/query, argv flags, env literals, store values)'
G mcp manifest --all --out "$R/out/manifest.json" > "$R/manifest-out.log" 2>&1 || { cat "$R/manifest-out.log"; exit 1; }
[[ -f "$R/out/manifest.json" ]] && ! grep -Fq 'manifest-secret-value' "$R/out/manifest.json" && grep -Fq 'wrote ' "$R/manifest-out.log"
echo 'ok 32 - --out writes the same scrubbed manifest to a file'
trust_ws
G mcp clients > "$R/manifest-clients.log" 2>&1 || { cat "$R/manifest-clients.log"; exit 1; }
[[ -f "$R/state/mcp/manifest.json" ]] && ! grep -Fq 'manifest-secret-value' "$R/state/mcp/manifest.json"
python3 -I -c 'import json,sys; m=json.load(open(sys.argv[1])); assert [s["name"] for s in m["servers"]]==["selected"], m' "$R/state/mcp/manifest.json"
echo 'ok 33 - registering clients writes <state>/mcp/manifest.json for the routes this machine serves'

# The macOS Node 24 auto-pick must hand the gateway a binary that runs: a
# Homebrew node@24 left broken by a formula upgrade (dyld: Library not loaded)
# would otherwise become GOJO_MCP_NODE, which the gateway treats as
# authoritative, so every route with a Node range would fail as "0.0.0".
node --input-type=module -e "
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workingNode24 } from '$B/src/mcp/control.mjs';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-node24-'));
const good = path.join(dir, 'good');
const bad = path.join(dir, 'bad');
const other = path.join(dir, 'other');
for (const f of [good, bad, other]) fs.writeFileSync(f, '');
const run = (file) => {
  if (file === good) return { status: 0, stdout: 'v24.24.0\n' };
  if (file === other) return { status: 0, stdout: 'v26.14.0\n' };
  return { status: 134, stdout: '', stderr: 'dyld: Library not loaded: /opt/homebrew/opt/simdjson/lib/libsimdjson.38.dylib\n' };
};
// a broken binary is skipped, never chosen, and reported with its own error
assert.deepEqual(workingNode24([bad, good], { run }), { file: good, broken: [bad + ' (dyld: Library not loaded: /opt/homebrew/opt/simdjson/lib/libsimdjson.38.dylib)'] });
assert.deepEqual(workingNode24([bad], { run }), { file: null, broken: [bad + ' (dyld: Library not loaded: /opt/homebrew/opt/simdjson/lib/libsimdjson.38.dylib)'] });
// only Node 24 counts: a newer Homebrew node is not a substitute
assert.deepEqual(workingNode24([other], { run }), { file: null, broken: [other + ' (v26.14.0)'] });
// an absent path is not reported as broken
assert.deepEqual(workingNode24([path.join(dir, 'missing')], { run }), { file: null, broken: [] });
// a probe that cannot start at all is skipped too
assert.equal(workingNode24([good], { run: () => ({ error: Object.assign(new Error('spawn failed'), { code: 'ENOEXEC' }), status: null }) }).file, null);
fs.rmSync(dir, { recursive: true, force: true });
"
echo 'ok 34 - the macOS node@24 auto-pick only uses a binary that runs and reports 24.x, and names one that does not'

# mcp up quotes the running gateway's fingerprint when it serves another catalog;
# whatever answers on the port is not necessarily gojo's, so only hex is shown.
node --input-type=module - "$B" <<'JS'
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { shortFingerprint } = await import(pathToFileURL(path.join(process.argv[2], 'src/mcp/control.mjs')).href);
assert.equal(shortFingerprint('aabb95c6f781159f739101f2263170b1f82fa7d85ae1d4b3e2ecb45d2af2ee79'), 'aabb95c6f781');
assert.equal(shortFingerprint('0123456789ab'), '0123456789ab');
for (const odd of ['\u001b]0;pwn\u0007aaaaaaaaaaaa', 'AABB95C6F781159F', 'aabb95c6f78', '', 'none', 42,
  { fingerprint: 'aabb95c6f781' }, ['aabb95c6f781'], null, undefined]) {
  assert.equal(shortFingerprint(odd), 'unknown', JSON.stringify(odd));
}
JS
echo 'ok 41 - mcp up shows only a hex gateway fingerprint, otherwise unknown (never text from the port)'

# Node and Python must resolve the same effective auth value. Invalid text fails
# before changing any client file or creating a backup.
K_SUM=$(SUM "$K"); C_SUM=$(SUM "$C"); D_SUM=$(SUM "$D"); X_SUM=$(SUM "$X")
KB_SUM=$(SUM "$K.bak"); CB_SUM=$(SUM "$C.bak"); DB_SUM=$(SUM "$D.bak")
GOJO_MCP_REQUIRE_TOKEN=garbage G --help > "$R/auth-invalid-help.log"
grep -Fq 'Usage:' "$R/auth-invalid-help.log"
if GOJO_MCP_REQUIRE_TOKEN=garbage G mcp clients > "$R/auth-invalid.log" 2>&1; then
  echo 'invalid gateway auth env was accepted' >&2; exit 1
fi
grep -Fq 'GOJO_MCP_REQUIRE_TOKEN' "$R/auth-invalid.log"
grep -Fq '0, false or no' "$R/auth-invalid.log"
[[ $(SUM "$K") == "$K_SUM" && $(SUM "$C") == "$C_SUM" && $(SUM "$D") == "$D_SUM" && $(SUM "$X") == "$X_SUM" ]]
[[ $(SUM "$K.bak") == "$KB_SUM" && $(SUM "$C.bak") == "$CB_SUM" && $(SUM "$D.bak") == "$DB_SUM" ]]
echo 'ok 35 - Node rejects invalid gateway auth before client writes or backups'

GOJO_MCP_REQUIRE_TOKEN=0 G mcp clients > "$R/auth-off.log"
python3 -I - "$K" "$C" "$D" "$X" <<'PY'
import json, sys, tomllib
from pathlib import Path
code, cursor, desktop = [json.loads(Path(f).read_text()) for f in sys.argv[1:4]]
codex = tomllib.loads(Path(sys.argv[4]).read_text())
base = __import__('os').environ['GOJO_MCP_GATEWAY']
assert code['mcpServers']['selected'] == {'type': 'http', 'url': f'{base}/profile/client-test/mcp/selected'}
assert 'headers' not in cursor['mcpServers']['selected']
assert not any('Authorization' in arg for arg in desktop['mcpServers']['selected']['args'])
assert 'bearer_token_env_var' not in codex['mcp_servers']['selected']
PY
G mcp clients > "$R/auth-on-again.log"
python3 -I - "$K" "$C" "$D" "$X" <<'PY'
import json, os, sys, tomllib
from pathlib import Path
code, cursor, desktop = [json.loads(Path(f).read_text()) for f in sys.argv[1:4]]
codex_text = Path(sys.argv[4]).read_text()
codex = tomllib.loads(codex_text)
token = Path(os.environ['GOJO_MCP_TOKEN_FILE']).read_text().strip()
assert code['mcpServers']['selected']['headersHelper']
assert 'headers' not in code['mcpServers']['selected'] and token not in json.dumps(code)
assert cursor['mcpServers']['selected']['headers']['Authorization'] == f'Bearer {token}'
assert any(f'Bearer {token}' in arg for arg in desktop['mcpServers']['selected']['args'])
assert codex['mcp_servers']['selected']['bearer_token_env_var'] == 'GOJO_MCP_GATEWAY_TOKEN'
assert token not in codex_text
PY
echo 'ok 36 - Node passes effective off/on auth through owned client migrations without exposing the Claude token'

G mcp status > "$R/auth-status-on.log" 2>&1
grep -Eq 'auth:.*client Bearer token required' "$R/auth-status-on.log"
! grep -Eq 'auth:.*OFF' "$R/auth-status-on.log"
GOJO_MCP_REQUIRE_TOKEN=0 G mcp status > "$R/auth-status-off.log" 2>&1
grep -Eq 'auth:.*OFF.*GOJO_MCP_REQUIRE_TOKEN=0' "$R/auth-status-off.log"
GOJO_MCP_HOST=0.0.0.0 GOJO_MCP_REQUIRE_TOKEN=0 G mcp status > "$R/auth-status-forced.log" 2>&1
grep -Eq 'auth:.*client Bearer token required.*forced: non-loopback' "$R/auth-status-forced.log"
python3 -I - "$R/auth-status-on.log" "$R/auth-status-off.log" "$R/auth-status-forced.log" <<'PY'
import os, sys
from pathlib import Path
token = Path(os.environ['GOJO_MCP_TOKEN_FILE']).read_text().strip()
assert all(token not in Path(name).read_text() for name in sys.argv[1:])
PY
echo 'ok 37 - mcp status reports required, explicit off, and forced auth without the token'

G doctor > "$R/auth-doctor-on.log" 2>&1 || true
! grep -Fq 'MCP gateway auth: OFF' "$R/auth-doctor-on.log"
GOJO_MCP_REQUIRE_TOKEN=0 G doctor > "$R/auth-doctor-off.log" 2>&1 || true
grep -Fq 'MCP gateway auth: OFF' "$R/auth-doctor-off.log"
grep -Fq 'any local process can call every gateway route' "$R/auth-doctor-off.log"
echo 'ok 38 - doctor warns only when effective gateway client auth is off'

node --input-type=module - "$B" <<'JS'
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const bundle = process.argv[2];
const { gatewayAuth, withGatewayAuthEnv } = await import(
  pathToFileURL(path.join(bundle, 'src/mcp/control.mjs')).href);
delete process.env.GOJO_MCP_HOST;
for (const raw of [undefined, '', '   ']) {
  if (raw === undefined) delete process.env.GOJO_MCP_REQUIRE_TOKEN;
  else process.env.GOJO_MCP_REQUIRE_TOKEN = raw;
  assert.equal(gatewayAuth().required, true);
  assert.equal(gatewayAuth().explicit, false);
  assert.equal(withGatewayAuthEnv({}).GOJO_MCP_REQUIRE_TOKEN, '1');
}
for (const raw of ['1', 'TRUE', ' Yes ']) {
  process.env.GOJO_MCP_REQUIRE_TOKEN = raw;
  assert.deepEqual([gatewayAuth().required, gatewayAuth().explicit, gatewayAuth().error], [true, true, null]);
  assert.equal(withGatewayAuthEnv({}).GOJO_MCP_REQUIRE_TOKEN, '1');
}
for (const raw of ['0', 'FALSE', ' No ']) {
  process.env.GOJO_MCP_REQUIRE_TOKEN = raw;
  assert.deepEqual([gatewayAuth().required, gatewayAuth().explicit, gatewayAuth().error], [false, true, null]);
  assert.equal(withGatewayAuthEnv({}).GOJO_MCP_REQUIRE_TOKEN, '0');
}
for (const raw of ['on', 'off', '2', 'garbage']) {
  process.env.GOJO_MCP_REQUIRE_TOKEN = raw;
  assert.match(gatewayAuth().error, /GOJO_MCP_REQUIRE_TOKEN/);
}
process.env.GOJO_MCP_REQUIRE_TOKEN = '0';
process.env.GOJO_MCP_HOST = '0.0.0.0';
assert.deepEqual([gatewayAuth().required, gatewayAuth().forced], [true, true]);
assert.equal(withGatewayAuthEnv({}).GOJO_MCP_REQUIRE_TOKEN, '1');
process.env.GOJO_MCP_REQUIRE_TOKEN = 'garbage';
assert.match(gatewayAuth().error, /GOJO_MCP_REQUIRE_TOKEN/);
JS
echo 'ok 39 - Node auth resolution matches Python for defaults, explicit values, invalid text, and forced remote auth'

# ── doctor: stale generated helper from an old Homebrew Cellar ──────────────
# A generated headersHelper naming a Cellar gojo.mjs deleted by an upgrade must
# WARN with a repair action, offline included, without running any helper,
# leaking the token, or complaining about an unrelated foreign helper.
cp "$K" "$R/k-before-stale.json"
cp "$DJ" "$R/dj-before-stale.json"
OLD_CELLAR="$R/Cellar/gojo/1.0.0/gojo.mjs"
FOREIGN_HELPER="$R/foreign-helper"
FOREIGN_RAN="$R/foreign-helper-ran"
python3 -I - "$K" "$DJ" "$PROFILE_NAME" "$OLD_CELLAR" "$FOREIGN_HELPER" "$FOREIGN_RAN" \
  "$GOJO_MCP_TOKEN_FILE" "$GOJO_MCP_GATEWAY" <<'PY'
import json, os, shlex, shutil, sys
from pathlib import Path
key, domain, profile, old_script, foreign_helper, marker, token_file, base = sys.argv[1:9]
old_script = Path(old_script).resolve()
old_script.parent.mkdir(parents=True, exist_ok=True)
old_script.write_text("// old Cellar gojo\n", encoding="utf-8")
old_script.unlink()  # a brew upgrade removed the old Cellar version
assert not old_script.exists()
stable_script = old_script.parents[3] / "homebrew" / "bin" / "gojo"
stable_script.parent.mkdir(parents=True, exist_ok=True)
stable_script.symlink_to(old_script)  # a broken unversioned Homebrew link
foreign = Path(foreign_helper)
foreign.write_text("#!/bin/sh\nprintf 'ran\\n' > %s\nprintf '{}\\n'\n" % shlex.quote(marker), encoding="utf-8")
os.chmod(foreign, 0o755)
node = shutil.which("node")
assert node, "need node for the generated helper fixture"
token_file = str(Path(token_file).resolve())
stale_helper = shlex.join([node, str(old_script), "mcp", "token", "--header-json", "--token-file", token_file])
foreign_command = shlex.join([str(foreign)])
live_script = old_script.parent.parent / "2.0.0" / "gojo.mjs"
live_script.parent.mkdir(parents=True, exist_ok=True)
live_script.write_text("import fs from 'node:fs'; fs.writeFileSync(%s, 'ran'); process.exit(1);\n" % json.dumps(str(marker)), encoding="utf-8")
live_helper = shlex.join([node, str(live_script), "mcp", "token", "--header-json", "--token-file", token_file])
stable_helper = shlex.join([node, str(stable_script), "mcp", "token", "--header-json", "--token-file", token_file])
token = Path(token_file).read_text(encoding="utf-8").strip()
assert token, "fixture gateway token is missing"
doc = {"mcpServers": {
    "stale-route": {"type": "http", "url": base.rstrip("/") + "/stale-route", "headersHelper": stale_helper},
    "stale-stable": {"type": "http", "url": base.rstrip("/") + "/stale-stable", "headersHelper": stable_helper},
    "manual-foreign": {"type": "http", "url": "https://example.invalid/foreign", "headersHelper": foreign_command},
    "live-route": {"type": "http", "url": base.rstrip("/") + "/live-route", "headersHelper": live_helper},
}}
Path(key).write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
assert token not in json.dumps(doc)
Path(domain).write_text(json.dumps({
    "schemaVersion": 1, "profile": profile, "repositories": {"submodules": False},
    "mcp": {"enabled": True, "servers": []},
}) + "\n", encoding="utf-8")
PY
G doctor --workspace "$GOJO_WORKSPACE" --offline > "$R/stale-doctor.log" 2> "$R/stale-doctor.err" || true
python3 -I - "$R/stale-doctor.log" "$R/stale-doctor.err" "$GOJO_MCP_TOKEN_FILE" \
  "$FOREIGN_RAN" "$OLD_CELLAR" "$FOREIGN_HELPER" <<'PY'
import sys
from pathlib import Path
out = Path(sys.argv[1]).read_text(encoding="utf-8")
err = Path(sys.argv[2]).read_text(encoding="utf-8")
token = Path(sys.argv[3]).read_text(encoding="utf-8").strip()
marker, old_script, foreign_helper = sys.argv[4:7]
old_script = str(Path(old_script).resolve())
stable_script = str(Path(old_script).parents[3] / "homebrew" / "bin" / "gojo")
assert '(offline)' in out, out
assert token and token not in out + err, "doctor leaked the gateway token"
assert not Path(marker).exists(), "doctor executed a headersHelper"
lines = out.splitlines() + err.splitlines()
stale = [line for line in out.splitlines() if 'stale-route' in line]
assert stale, out
assert any('WARN' in line and 'headersHelper' in line and 'gojo mcp clients' in line and old_script in line
           for line in stale), stale
stable_stale = [line for line in out.splitlines() if 'stale-stable' in line]
assert any('WARN' in line and 'headersHelper' in line and 'gojo mcp clients' in line and stable_script in line
           for line in stable_stale), stable_stale
assert not any('manual-foreign' in line or 'live-route' in line or foreign_helper in line for line in lines), lines
PY
cp "$R/k-before-stale.json" "$K"
cp "$R/dj-before-stale.json" "$DJ"
echo 'ok 40 - doctor --offline warns about a generated helper whose Cellar gojo.mjs was deleted, names the repair, never runs helpers, leaks no token, and ignores foreign helpers'

printf '%s\n' 'PASS: MCP client tests'
