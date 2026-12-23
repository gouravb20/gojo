#!/bin/bash
# The azure-devops extension of az: gojo doctor warns when a workspace with an
# Azure DevOps repository has az without it, gojo setup installs it with
# --install-tools (never with -y, never for a workspace without Azure DevOps
# repositories). A fake az stands in for the real one.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-az-ext.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-az-ext.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_TRUST
G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }

cat > "$R/bin/az" <<'FAKE'
#!/bin/bash
printf '%s\n' "$*" >> "$AZ_CALLS"
case "$1 $2" in
  '--version '*|'--version') echo 'azure-cli 2.0'; exit 0 ;;
  'extension show') [[ -e $AZ_EXT ]] && { echo 1.0.0; exit 0; }; exit 1 ;;
  'extension add') : > "$AZ_EXT"; exit 0 ;;
esac
exit 0
FAKE
chmod +x "$R/bin/az"
export AZ_CALLS="$R/az.calls" AZ_EXT="$R/az.ext" PATH="$R/bin:$PATH"

mk() { # <dir> <repo url>
  mkdir -p "$1/.gojo" "$1/repos/shop"
  python3 -I - "$1" "$SOURCE" "$2" <<'PY'
import json, sys
ws, source, url = sys.argv[1:4]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [{'path': 'repos/shop/api', 'repo': url}], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
PY
  git -C "$1" init -qb main
}
ADO=$R/ado; GH=$R/gh
mk "$ADO" 'https://dev.azure.com/acme/Shop/_git/api'
mk "$GH" 'https://github.com/acme/api.git'

# 1. doctor warns, naming the command
rm -f "$AZ_EXT" "$AZ_CALLS"
GOJO_WORKSPACE="$ADO" G doctor > "$R/d1.log" 2>&1
grep -Fq 'az has no azure-devops extension' "$R/d1.log" && grep -Fq 'az extension add --name azure-devops --yes' "$R/d1.log" \
  && ok 'doctor warns that az lacks the azure-devops extension for an Azure DevOps workspace' || { cat "$R/d1.log"; fail 'doctor warning'; }
grep -q 'extension add' "$AZ_CALLS" && fail 'doctor installed the extension' || ok 'doctor only asks, it installs nothing'

# 2. a GitHub-only workspace is not nagged
GOJO_WORKSPACE="$GH" G doctor > "$R/d2.log" 2>&1
! grep -Fq 'azure-devops extension' "$R/d2.log" && ok 'a workspace without Azure DevOps repositories is not warned' || fail 'github workspace warned'

# 3. setup: -y and a missing terminal only print the command
GOJO_WORKSPACE="$ADO" G setup -y --no-mcp --no-plugins --no-agents </dev/null > "$R/s1.log" 2>&1
[[ ! -e "$AZ_EXT" ]] && grep -Fq 'az extension add --name azure-devops --yes' "$R/s1.log" && ok 'setup -y prints the command and installs nothing' || { cat "$R/s1.log"; fail 'setup -y'; }

# 4. --install-tools installs it, and doctor is quiet afterwards
GOJO_WORKSPACE="$ADO" G setup --install-tools --no-mcp --no-plugins --no-agents </dev/null > "$R/s2.log" 2>&1
[[ -e "$AZ_EXT" ]] && grep -Fq 'azure-devops extension installed' "$R/s2.log" && ok 'setup --install-tools installs the extension' || { cat "$R/s2.log"; fail 'setup --install-tools'; }
GOJO_WORKSPACE="$ADO" G doctor > "$R/d3.log" 2>&1
! grep -Fq 'azure-devops extension' "$R/d3.log" && ok 'doctor no longer warns' || fail 'doctor still warns'

# 5. without az there is nothing to check
rm -f "$AZ_EXT"; mv "$R/bin/az" "$R/az.off"
mkdir -p "$R/nodebin" && ln -sf "$(command -v node)" "$R/nodebin/node"
PATH="$R/nodebin:/usr/bin:/bin" GOJO_WORKSPACE="$ADO" G doctor > "$R/d4.log" 2>&1
! grep -Fq 'azure-devops extension' "$R/d4.log" && ok 'no az on PATH: no extension warning' || fail 'warned without az'

echo "PASS: $pass az-extension tests"
