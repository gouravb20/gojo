#!/bin/bash
# gojo init-profile: deterministic CLI detection, per-platform install
# commands, and the user's own client MCP servers (never a workspace's) moved
# into the new profile on request. Stub binaries only; isolated HOME/state,
# no network, no gateway.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-init-profile.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-init-profile.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
NODE=$(command -v node)
mkdir -p "$R/home" "$R/bin" "$R/ws/.gojo/profiles/p"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
# Hermetic PATH: only the stubs plus the plain utilities this script uses. A
# CI runner ships real CLIs in /usr/bin (az, gh...), which would make the
# "missing" tools present.
mkdir -p "$R/sys"
for c in bash sh env cat grep sed mkdir chmod rm cp ls head tail tr wc dirname basename mktemp expect; do
  p=$(command -v "$c" 2>/dev/null) && ln -s "$p" "$R/sys/$c"
done
export PATH="$R/bin:$R/sys"
unset GOJO_WORKSPACE GOJO_PROFILE XDG_CONFIG_HOME

G() { "$NODE" "$SOURCE/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
json() { "$NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=(function(){return eval(process.argv[2])})();if(!v){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }
stub() { printf '#!/bin/bash\necho "%s 1.2.3"\n' "$1" > "$R/bin/$1"; chmod +x "$R/bin/$1"; }
for t in git gh claude; do stub "$t"; done
# The profile's own tool records each run, to prove when its check executes.
printf '#!/bin/bash\n: > "%s/valar-ran"\necho "valar 1.2.3"\n' "$R" > "$R/bin/valar"; chmod +x "$R/bin/valar"

W="$R/ws"
cat > "$W/.gojo/profiles/p/gojo.json" <<'EOF'
{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false},
 "tools":[{"name":"valar","check":["valar","--version"],"install":{"linux":["bash","-lc","internal-installer"]},"hint":"internal tooling page"}]}
EOF
printf '%s\n' '{"servers":{"from-base":{"url":"http://base.invalid/mcp"}}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
cat > "$W/domain.json" <<'EOF'
{"schemaVersion":1,"profile":"p","teamName":"team","repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":true,"servers":["route-http"]}}
EOF

# MCP servers configured directly in clients. User scope: Claude Code user
# config and Cursor; a gojo gateway entry; and a workspace-scope entry
# (<ws>/.mcp.json) that init-profile must never read.
mkdir -p "$CLAUDE_CONFIG_DIR" "$HOME/.cursor"
cat > "$CLAUDE_CONFIG_DIR/.claude.json" <<EOF
{"mcpServers":{
  "user-http":{"type":"http","url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer header-secret-marker"}},
  "user-stdio":{"command":"user-server","args":["--stdio"],"env":{"USER_API_TOKEN":"env-secret-marker"}},
  "gateway-route":{"type":"http","url":"http://127.0.0.1:3100/gateway-route"}},
 "projects":{"$R/ws":{"mcpServers":{"ws-local":{"command":"ws-local-server"}}}}}
EOF
printf '%s\n' '{"mcpServers":{"user-stdio":{"command":"user-server","args":["--stdio"],"env":{"USER_API_TOKEN":"env-secret-marker"}},"gw":{"url":"http://127.0.0.1:3100/mcp/gw"}}}' > "$HOME/.cursor/mcp.json"
printf '%s\n' '{"mcpServers":{"ws-project":{"command":"ws-project-server"}}}' > "$W/.mcp.json"

# The workspace is not trusted yet: its environment's own check command must
# not run, and the report says so instead of guessing.
G init-profile --workspace "$W" > "$R/untrusted.log" 2>&1 || { cat "$R/untrusted.log"; fail 'untrusted detection report'; }
[[ ! -e $R/valar-ran ]] && ok "an untrusted shared environment's check command is not executed" || { cat "$R/untrusted.log"; fail 'untrusted check ran'; }
grep -Fq '3 present, 5 missing, 1 not checked (9 known)' "$R/untrusted.log" && grep -Eq 'valar +not checked' "$R/untrusted.log" \
  && grep -Fq 'gojo trust --show' "$R/untrusted.log" && ok 'the report lists it as not checked and points at the trust review' || { cat "$R/untrusted.log"; fail 'untrusted counts'; }
G trust --show --workspace "$W" > "$R/show.log" 2>&1
grep -Fq 'valar: check valar --version; install on linux: bash -lc internal-installer' "$R/show.log" \
  && ok 'the trust review names the environment tool, its check and its install command' || { cat "$R/show.log"; fail 'trust lists tool'; }
G trust --workspace "$W" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'gojo trust'; }

G init-profile --workspace "$W" > "$R/report.log" 2>&1 || { cat "$R/report.log"; fail 'detection report'; }
[[ -e $R/valar-ran ]] && ok 'once trusted, the environment check runs' || { cat "$R/report.log"; fail 'trusted check did not run'; }
grep -Fq '4 present, 5 missing (9 known)' "$R/report.log" && ok 'the report counts present and missing tools, including the profile-declared one' || { cat "$R/report.log"; fail 'counts'; }
grep -Eq 'az +missing +-> +.+' "$R/report.log" && ok 'a missing tool shows this platform’s install command' || { cat "$R/report.log"; fail 'install hint'; }
grep -Fq 'MCP servers in your clients (user scope, not via the gateway): 2' "$R/report.log" && grep -Eq 'user-stdio +stdio +Claude Code, Cursor +needs USER_API_TOKEN' "$R/report.log" && ok 'the report lists the user-scope client MCP servers with their clients and variable names' || { cat "$R/report.log"; fail 'user servers'; }
! grep -Eq 'gateway-route|ws-local|ws-project| gw ' "$R/report.log" && ok 'gateway routes and workspace-scope servers are not listed' || { cat "$R/report.log"; fail 'scope leak'; }
! grep -Fq 'secret-marker' "$R/report.log" && ok 'no credential value is printed' || fail 'value printed'
[[ -e $W/.gojo/profiles/team ]] && fail 'the report created a profile' || ok 'without a name nothing is written'

G init-profile team --workspace "$W" --mcp user-http,user-stdio > "$R/create.log" 2>&1 || { cat "$R/create.log"; fail 'init-profile team'; }
M="$W/.gojo/profiles/team/gojo.json"
[[ -f $M ]] && json "$M" 'j.name==="team" && j.tools.length===6' && ok 'a new environment is created with every environment tool' || { cat "$R/create.log"; fail 'manifest'; }
json "$M" '!j.tools.some(t=>t.name==="claude"||t.name==="cursor") && !j.tools.some(t=>"scope" in t)' && ok 'agent CLIs stay out of the environment (they are a workspace choice)' || fail 'agent CLIs in profile'
grep -Fq 'declare the one your team uses in domain.json tools' "$R/create.log" && ok 'and the report says where they belong' || { cat "$R/create.log"; fail 'workspace hint'; }
json "$M" 'const az=j.tools.find(t=>t.name==="az"); az.install.darwin[1]==="install" && az.install.linux[0]==="bash" && az.install.win32[0]==="winget"' && ok 'install commands are recorded per platform' || fail 'per-platform install'
json "$M" 'const v=j.tools.find(t=>t.name==="valar"); v.install.linux[2]==="internal-installer"' && ok 'the source profile’s own (internal) tool is carried over' || fail 'internal tool'
json "$W/domain.json" 'j.profile==="p"' && ok 'the workspace’s environment is not switched' || fail 'domain switched'

C="$W/.gojo/profiles/team/mcp-catalog.json"
json "$C" 'const r=j.servers["user-http"]; r.url==="https://example.invalid/mcp" && r.headers.Authorization==="Bearer ${USER_HTTP_TOKEN}" && r.requiredEnv[0]==="USER_HTTP_TOKEN"' && ok '--mcp moves an http server: the Authorization value becomes a ${VAR} reference' || { cat "$C"; fail 'http route'; }
json "$C" 'const r=j.servers["user-stdio"]; r.command.join(" ")==="user-server --stdio" && r.env.USER_API_TOKEN==="${USER_API_TOKEN}" && r.requiredEnv[0]==="USER_API_TOKEN"' && ok 'a stdio server keeps its argv; env values become ${VAR} references' || { cat "$C"; fail 'stdio route'; }
json "$C" 'j.servers["from-base"] && !j.servers["ws-local"] && !j.servers["ws-project"] && !j.servers["gateway-route"]' && ok 'the source profile routes are kept and nothing workspace-scoped is imported' || { cat "$C"; fail 'catalog contents'; }
json "$GOJO_SECRETS_FILE" 'j.USER_HTTP_TOKEN==="header-secret-marker" && j.USER_API_TOKEN==="env-secret-marker"' && ok 'the values go to the local credential store' || fail 'store'
! grep -rFq 'secret-marker' "$W/.gojo/profiles/team" "$W/domain.json" "$R/create.log" && ok 'no credential value lands in the profile, domain.json or the output' || fail 'secret copied'
json "$CLAUDE_CONFIG_DIR/.claude.json" 'j.mcpServers["user-http"] && j.mcpServers["user-stdio"]' && [[ ! -e $W/domain.local.json ]] && ok 'a profile this workspace does not use: client entries and the selection are untouched' || fail 'touched clients'
grep -Fq 'gojo mcp move user-http user-stdio' "$R/create.log" && ok 'and it says how to finish the move once the profile is in use' || { cat "$R/create.log"; fail 'next step'; }
G profile validate "$W/.gojo/profiles/team" --workspace "$W" > "$R/validate.log" 2>&1 && ok 'the generated environment validates' || { cat "$R/validate.log"; fail 'validate'; }

G init-profile team --workspace "$W" > "$R/again.log" 2>&1 && fail 'an existing profile was overwritten' || grep -Fq 'not empty' "$R/again.log" && ok 'an existing profile directory is never overwritten' || { cat "$R/again.log"; fail 'overwrite'; }
G init-profile --json --workspace "$W" > "$R/report.json" 2>&1 || { cat "$R/report.json"; fail 'json report'; }
"$NODE" -e 'const fs=require("fs");const t=fs.readFileSync(process.argv[1],"utf8");const j=JSON.parse(t.slice(t.indexOf("{")));if(j.tools.length!==9||j.mcp.length!==2||j.mcp[1].requiredEnv[0]!=="USER_API_TOKEN"||j.mcp[1].clients.length!==2||j.tools.find(t=>t.name==="claude").scope!=="workspace")process.exit(1)' "$R/report.json" && ! grep -Fq 'secret-marker' "$R/report.json" && ok '--json emits the same inventory for scripts, without values' || fail 'json output'
G init-profile other --workspace "$W" -y > "$R/yes.log" 2>&1 || { cat "$R/yes.log"; fail 'init-profile -y'; }
json "$W/.gojo/profiles/other/mcp-catalog.json" '!j.servers["user-http"] && !j.servers["user-stdio"]' && ok '-y without --mcp moves no server' || fail '-y moved'
G init-profile third --workspace "$W" --mcp nope > "$R/bad.log" 2>&1 && fail 'unknown --mcp accepted' || grep -Fq 'not among your client MCP servers: nope' "$R/bad.log" && ok 'an unknown --mcp name is refused' || { cat "$R/bad.log"; fail 'bad mcp'; }

# Under a terminal it asks which servers move (default none).
if command -v expect >/dev/null 2>&1; then
  expect -c "set timeout 30; log_file -noappend $R/tty.log; spawn $NODE $SOURCE/gojo.mjs init-profile ttyprof --workspace $W; expect -timeout 30 \"Move which of your MCP servers into ttyprof\" {send \"user-stdio\\r\"} timeout {exit 9}; expect -timeout 60 eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/tty.log"; fail 'tty prompt'; }
  json "$W/.gojo/profiles/ttyprof/mcp-catalog.json" 'j.servers["user-stdio"] && !j.servers["user-http"]' && ok 'under a terminal it asks which servers move and moves only those' || { cat "$R/tty.log"; fail 'tty move'; }
else
  ok 'interactive server choice (expect not installed)'
fi

echo "PASS: $pass init-profile tests"
