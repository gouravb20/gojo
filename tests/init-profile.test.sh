#!/bin/bash
# gojo init-profile: deterministic CLI detection, per-platform install
# commands, and the gateway manifest becoming the new profile's MCP catalog.
# Stub binaries only; isolated HOME/state, no network, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-init-profile.XXXXXX")
R=$(cd "$R" && pwd -P)
trap 'rm -rf "$R"' EXIT
NODE=$(command -v node)
mkdir -p "$R/home" "$R/bin" "$R/ws/.gojo/profiles/p"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export PATH="$R/bin:/usr/bin:/bin"
unset GOJO_WORKSPACE GOJO_PROFILE

G() { "$NODE" "$SOURCE/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
json() { "$NODE" -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=(function(){return eval(process.argv[2])})();if(!v){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }
stub() { printf '#!/bin/bash\necho "%s 1.2.3"\n' "$1" > "$R/bin/$1"; chmod +x "$R/bin/$1"; }
for t in git gh claude valar; do stub "$t"; done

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

# The gateway's combined manifest, as `gojo mcp manifest` writes it.
mkdir -p "$GOJO_STATE_DIR/mcp"
cat > "$GOJO_STATE_DIR/mcp/manifest.json" <<'EOF'
{"schemaVersion":1,"fingerprint":"abc","servers":[
 {"name":"route-http","kind":"http","url":"http://example.invalid/mcp","requiredEnv":["ROUTE_TOKEN"],"configured":true,"enabled":true,"headers":{"Authorization":"Bearer secret-marker-value"}},
 {"name":"route-stdio","kind":"stdio","command":["route-server","--stdio"],"args":["--flag"],"requiredEnv":[],"configured":true,"enabled":false},
 {"name":"route-bundle","kind":"mcpb","configured":false,"enabled":false}]}
EOF

G init-profile --workspace "$W" > "$R/report.log" 2>&1 || { cat "$R/report.log"; fail 'detection report'; }
grep -Fq '4 present, 3 missing (7 declared)' "$R/report.log" && ok 'the report counts present and missing tools, including the profile-declared one' || { cat "$R/report.log"; fail 'counts'; }
grep -Eq 'az +missing +-> +.+' "$R/report.log" && ok 'a missing tool shows this platform’s install command' || { cat "$R/report.log"; fail 'install hint'; }
grep -Fq '3 MCP route(s)' "$R/report.log" && ok 'the gateway manifest is read for the report' || { cat "$R/report.log"; fail 'manifest count'; }
[[ -e $W/.gojo/profiles/team ]] && fail 'the report created a profile' || ok 'without a name nothing is written'

G init-profile team --workspace "$W" > "$R/create.log" 2>&1 || { cat "$R/create.log"; fail 'init-profile team'; }
M="$W/.gojo/profiles/team/gojo.json"
[[ -f $M ]] && json "$M" 'j.name==="team" && j.tools.length===7' && ok 'a new environment is created with every declared tool' || { cat "$R/create.log"; fail 'manifest'; }
json "$M" 'const az=j.tools.find(t=>t.name==="az"); az.install.darwin[1]==="install" && az.install.linux[0]==="bash" && az.install.win32[0]==="winget"' && ok 'install commands are recorded per platform' || fail 'per-platform install'
json "$M" 'const c=j.tools.find(t=>t.name==="cursor"); !c.install.linux && !c.install.win32 && c.install.darwin && c.hint' && ok 'a tool without a one-line install keeps only its hint' || fail 'cursor install'
json "$M" 'const v=j.tools.find(t=>t.name==="valar"); v.install.linux[2]==="internal-installer"' && ok 'the source profile’s own (internal) tool is carried over' || fail 'internal tool'
json "$W/domain.json" 'j.profile==="p"' && ok 'the workspace’s environment is not switched' || fail 'domain switched'

C="$W/.gojo/profiles/team/mcp-catalog.json"
json "$C" 'j.servers["route-http"].url==="http://example.invalid/mcp" && j.servers["route-http"].requiredEnv[0]==="ROUTE_TOKEN"' && ok 'manifest routes become catalog entries with variable names' || fail 'http route'
json "$C" 'j.servers["route-stdio"].command[0]==="route-server" && j.servers["from-base"]' && ok 'stdio routes and the source profile’s own routes are kept' || fail 'stdio route'
json "$C" '!j.servers["route-bundle"]' && ok 'bundle-pinned routes are not invented from a manifest' || fail 'bundle route'
! grep -Fq 'secret-marker-value' "$C" && ! grep -Fq 'secret-marker-value' "$M" && ok 'no credential or header value is copied into the new profile' || fail 'secret copied'
G profile validate "$W/.gojo/profiles/team" --workspace "$W" > "$R/validate.log" 2>&1 && ok 'the generated environment validates' || { cat "$R/validate.log"; fail 'validate'; }

G init-profile team --workspace "$W" > "$R/again.log" 2>&1 && fail 'an existing profile was overwritten' || grep -Fq 'not empty' "$R/again.log" && ok 'an existing profile directory is never overwritten' || { cat "$R/again.log"; fail 'overwrite'; }
G init-profile --json --workspace "$W" > "$R/report.json" 2>&1 || { cat "$R/report.json"; fail 'json report'; }
"$NODE" -e 'const fs=require("fs");const t=fs.readFileSync(process.argv[1],"utf8");const j=JSON.parse(t.slice(t.indexOf("{")));if(j.tools.length!==7||j.mcp.length!==3)process.exit(1)' "$R/report.json" && ok '--json emits the same inventory for scripts' || fail 'json output'

echo "PASS: $pass init-profile tests"
