#!/bin/bash
# gojo mcp move: MCP servers configured directly in a client move into the
# environment's catalog, are enabled for this user (domain.local.json), and the
# hand-made client entries are replaced by gateway routes. Credential values go
# to the local store only. Isolated HOME/CLAUDE_CONFIG_DIR, no network, no
# gateway process (client registration only).
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-mcp-move.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-mcp-move.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R/home/.cursor" "$R/home/.claude" "$R/home/.codex" "$R/ws/.gojo/profiles/p"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_MCP_PORT=39917
unset GOJO_WORKSPACE GOJO_PROFILE XDG_CONFIG_HOME GOJO_MCP_GATEWAY

G() { node "$SOURCE/gojo.mjs" "$@" --workspace "$W"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
json() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=(function(){return eval(process.argv[2])})();if(!v){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }

W="$R/ws"
printf '%s\n' '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
printf '%s\n' '{"servers":{"existing":{"url":"http://existing.invalid/mcp"}}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
printf '%s\n' '{"schemaVersion":1,"profile":"p","teamName":"team","repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":["existing"]}}' > "$W/domain.json"
CLAUDE="$CLAUDE_CONFIG_DIR/.claude.json" CURSOR="$HOME/.cursor/mcp.json" CODEX="$HOME/.codex/config.toml"
cat > "$CLAUDE" <<'EOF'
{"numStartups":3,"mcpServers":{
  "user-stdio":{"command":"user-server","args":["--stdio","--token","argv-secret-marker"],"env":{"USER_API_TOKEN":"env-secret-marker"}},
  "user-http":{"type":"http","url":"https://example.invalid/mcp","headers":{"Authorization":"Bearer header-secret-marker"}}}}
EOF
# gw and gwp are gateway entries (any profile segment); gwx only looks like one (another route name in its path).
printf '%s\n' '{"mcpServers":{"user-stdio":{"command":"user-server","args":["--stdio","--token","argv-secret-marker"],"env":{"USER_API_TOKEN":"env-secret-marker"}},"gw":{"url":"http://127.0.0.1:3100/mcp/gw"},"gwp":{"url":"http://127.0.0.1:3100/profile/other/mcp/gwp","headers":{"Authorization":"Bearer gateway-token-marker"}},"gwx":{"url":"http://127.0.0.1:3100/profile/p/mcp/elsewhere"}}}' > "$CURSOR"
cat > "$CODEX" <<'EOF'
model = "keep-this-setting"
[mcp_servers.codex-http]
url = "https://codex.example.invalid/mcp"
bearer_token_env_var = "CODEX_UPSTREAM_TOKEN"
http_headers = { X-Manual = "codex-header-secret-marker" }
env_http_headers = { X-Api-Key = "CODEX_API_KEY" }
[mcp_servers.gw]
url = "http://127.0.0.1:3100/mcp/gw"
[mcp_servers.gwp]
url = "http://127.0.0.1:3100/profile/p/mcp/gwp"
bearer_token_env_var = "GOJO_MCP_GATEWAY_TOKEN"
EOF
printf '%s\n' '{"mcpServers":{"ws-project":{"command":"ws-project-server","env":{"WS_KEY":"ws-secret-marker"}}}}' > "$W/.mcp.json"
cd "$W"

# 1. bare: lists user-scope servers, never gateway entries or workspace ones
G mcp move > "$R/list.log" 2>&1 || { cat "$R/list.log"; fail 'list'; }
grep -Eq 'user-stdio +stdio +Claude Code, Cursor' "$R/list.log" && grep -Fq 'user-http' "$R/list.log" && grep -Fq 'codex-http' "$R/list.log" && ! grep -Eq ' gw |ws-project' "$R/list.log" && ok 'bare mcp move lists the user-scope client servers, without gateway or workspace entries' || { cat "$R/list.log"; fail 'listing'; }
! grep -Fq 'gwp' "$R/list.log" && grep -Fq 'gwx' "$R/list.log" && ok 'a /profile/<any>/mcp/<name> gateway entry is not listed; one naming another route is' || { cat "$R/list.log"; fail 'profile-form listing'; }
cp "$CURSOR" "$R/cursor.gwp"; cp "$CODEX" "$R/codex.gwp"
if G mcp move gwp -y > "$R/gwp.log" 2>&1; then cat "$R/gwp.log"; fail 'a /profile/ gateway entry was moved'; fi
grep -Fq 'is not configured directly in your user-scope clients' "$R/gwp.log" && cmp -s "$CURSOR" "$R/cursor.gwp" && cmp -s "$CODEX" "$R/codex.gwp" \
  && ! grep -Fq '"gwp"' "$W/.gojo/profiles/p/mcp-catalog.json" && ! grep -Fq 'gateway-token-marker' "$R/gwp.log" \
  && ok 'gojo mcp move never moves a /profile/... gateway entry, and touches no file' || { cat "$R/gwp.log"; fail 'profile-form move'; }

# 2. -y: catalog + selection + store, client entries removed after a backup, gateway entry registered
G mcp move user-stdio -y > "$R/move.log" 2>&1 || { cat "$R/move.log"; fail 'move -y'; }
C="$W/.gojo/profiles/p/mcp-catalog.json"
json "$C" 'const r=j.servers["user-stdio"]; r.command.join(" ")==="user-server --stdio --token ${USER_STDIO_TOKEN}" && r.env.USER_API_TOKEN==="${USER_API_TOKEN}" && j.servers.existing' && ok 'the server is in the environment catalog with ${VAR} references (argv and env)' || { cat "$C"; fail 'catalog'; }
json "$GOJO_SECRETS_FILE" 'j.USER_API_TOKEN==="env-secret-marker" && j.USER_STDIO_TOKEN==="argv-secret-marker"' && ok 'the values are in the local credential store' || fail 'store'
json "$W/domain.local.json" 'j.mcp.servers.includes("user-stdio") && j.mcp.servers.includes("existing")' && json "$W/domain.json" '!j.mcp.servers.includes("user-stdio")' && ok 'it is enabled for this user (domain.local.json), not in the shared domain.json' || fail 'selection'
json "$CLAUDE" '!j.mcpServers["user-stdio"] && j.mcpServers["user-http"] && j.numStartups===3' && json "$CURSOR" 'j.mcpServers.gw' && ok 'the hand-made entries are removed from every client that had them; the rest of each file is kept' || fail 'client removal'
ls "$CLAUDE".gojo-*.bak "$CURSOR".gojo-*.bak > /dev/null 2>&1 && grep -Fq 'user-stdio' "$(ls "$CURSOR".gojo-*.bak | head -1)" && ok 'each edited client config is backed up first' || fail 'backup'
# The catalog changed, so the workspace must be trusted again before clients
# are registered: move never bypasses the trust gate.
grep -Fq 'gojo mcp clients' "$R/move.log" && ok 'a changed environment is not registered without trust; it says how to finish' || { cat "$R/move.log"; fail 'trust hint'; }
G trust > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'trust'; }
G mcp clients > "$R/clients.log" 2>&1 || { cat "$R/clients.log"; fail 'mcp clients'; }
json "$CURSOR" 'j.mcpServers["user-stdio"]?.url === "http://127.0.0.1:39917/profile/p/mcp/user-stdio"' && ok 'the gateway route (the profile URL) then replaces the client entry' || { cat "$R/clients.log"; cat "$CURSOR"; fail 'gateway entry'; }
! grep -rFq 'secret-marker' "$W/.gojo" "$W/domain.json" "$W/domain.local.json" "$R/move.log" && ok 'no credential value lands in the profile, domain files or output' || fail 'secret leak'

# 3. without a terminal and without -y: profile + selection only, client configs untouched
cp "$CLAUDE" "$R/claude.before"
G mcp move user-http > "$R/nontty.log" 2>&1 < /dev/null || { cat "$R/nontty.log"; fail 'move non-tty'; }
json "$C" 'j.servers["user-http"].headers.Authorization==="Bearer ${USER_HTTP_TOKEN}"' && ok 'an Authorization header becomes Bearer ${VAR}' || { cat "$C"; fail 'header'; }
cmp -s "$CLAUDE" "$R/claude.before" && grep -Fq 'remove these entries yourself' "$R/nontty.log" && ok 'without a terminal and without -y no client config is edited; it says what to remove' || { cat "$R/nontty.log"; fail 'non-tty edit'; }

# 4. Codex TOML discovery preserves environment references and removes only the moved table.
G mcp move codex-http -y > "$R/codex-move.log" 2>&1 || { cat "$R/codex-move.log"; fail 'Codex move'; }
json "$C" 'const r=j.servers["codex-http"]; r.headers.Authorization==="Bearer ${CODEX_UPSTREAM_TOKEN}" && r.headers["X-Api-Key"]==="${CODEX_API_KEY}" && r.headers["X-Manual"]==="${CODEX_HTTP_X_MANUAL}"' && ok 'Codex bearer and environment headers stay references; literal headers use the credential store' || { cat "$C"; fail 'Codex catalog'; }
json "$GOJO_SECRETS_FILE" 'j.CODEX_HTTP_X_MANUAL==="codex-header-secret-marker" && !("CODEX_UPSTREAM_TOKEN" in j) && !("CODEX_API_KEY" in j)' && ok 'Codex environment values are neither read nor copied' || fail 'Codex credential references'
python3 -I - "$CODEX" <<'PY'
import sys, tomllib
d = tomllib.load(open(sys.argv[1], 'rb'))
assert d['model'] == 'keep-this-setting'
assert 'codex-http' not in d['mcp_servers'] and 'gw' in d['mcp_servers'] and 'gwp' in d['mcp_servers']
PY
ok 'the Codex table is removed while unrelated TOML and gateway routes remain' || fail 'Codex removal'
ls "$CODEX".gojo-*.bak >/dev/null 2>&1 && grep -Fq 'codex-http' "$(ls "$CODEX".gojo-*.bak | head -1)" && ok 'the Codex config is backed up before removal' || fail 'Codex backup'
G trust > "$R/codex-trust.log" 2>&1 || { cat "$R/codex-trust.log"; fail 'Codex trust'; }
G mcp clients > "$R/codex-clients.log" 2>&1 || { cat "$R/codex-clients.log"; fail 'Codex client registration'; }
grep -Fxq 'url = "http://127.0.0.1:39917/profile/p/mcp/codex-http"' "$CODEX" && ! grep -Fq 'codex-header-secret-marker' "$R/codex-move.log" && ok 'the gateway route replaces the direct Codex server without exposing its credential' || fail 'Codex gateway route'

# 5. --from workspace moves this workspace's own client entries
G mcp move ws-project --from workspace -y > "$R/ws.log" 2>&1 || { cat "$R/ws.log"; fail 'move --from workspace'; }
json "$C" 'j.servers["ws-project"].env.WS_KEY==="${WS_KEY}"' && json "$GOJO_SECRETS_FILE" 'j.WS_KEY==="ws-secret-marker"' && ok '--from workspace moves a workspace client server into the environment' || { cat "$R/ws.log"; fail 'workspace move'; }
G mcp move ws-project > "$R/scope.log" 2>&1 && fail 'a workspace server moved as user scope' || grep -Fq 'is not configured directly in your user-scope clients' "$R/scope.log" && ok 'the default (user) scope does not see workspace entries' || { cat "$R/scope.log"; fail 'scope'; }

# 6. a different definition under an existing route name needs --replace
printf '%s\n' '{"mcpServers":{"existing":{"command":"other-server"}}}' > "$CURSOR"
G mcp move existing -y > "$R/conflict.log" 2>&1 && fail 'a conflicting route was overwritten' || grep -Fq 'rerun with --replace' "$R/conflict.log" && ok 'a different definition under an existing route name is refused' || { cat "$R/conflict.log"; fail 'conflict'; }
G mcp move existing --replace > "$R/replace.log" 2>&1 < /dev/null && json "$C" 'j.servers.existing.command[0]==="other-server"' && ok '--replace overwrites it' || { cat "$R/replace.log"; fail 'replace'; }

# 7. a bundled environment is read-only
node -e 'const fs=require("fs");const f=process.argv[1];const d=JSON.parse(fs.readFileSync(f,"utf8"));d.profile="base";fs.writeFileSync(f,JSON.stringify(d))' "$W/domain.json"
printf '%s\n' '{"mcpServers":{"another":{"command":"another-server"}}}' > "$CURSOR"
G mcp move another -y > "$R/bundled.log" 2>&1 && fail 'moved into a bundled environment' || grep -Fq 'read-only here' "$R/bundled.log" && ok 'a bundled environment is refused with a way out' || { cat "$R/bundled.log"; fail 'bundled'; }
G mcp move another --to workspace > "$R/to.log" 2>&1 && fail '--to workspace accepted' || grep -Fq 'can only move into the environment' "$R/to.log" && ok '--to accepts only the environment' || { cat "$R/to.log"; fail '--to'; }

echo "PASS: $pass mcp move tests"
