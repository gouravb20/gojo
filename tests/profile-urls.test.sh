#!/bin/bash
# 0.39.0, engine level: MCP servers at /profile/<pname>/mcp/<name>.
# tests/profile_urls_test.py runs mcp/engine.py as a subprocess with a temp HOME and
# ephemeral loopback ports (never 3100); this wrapper owns its temp directory.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Guard: R is deleted on exit and used as a pgrep pattern, so it must be our own fresh
# temp directory, never the checkout or the directory the suite started in.
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-profile-urls.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
R_START_PWD=$PWD
r_ok() {
  [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-profile-urls.?????? \
     && $R != / && $R != "$R_START_PWD" && $R != "$SOURCE" && $SOURCE != "$R"/* && $R_START_PWD != "$R"/* ]]
}
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || exit 1
reap() { local pid; r_ok || return 0; for pid in $(pgrep -f -- "$R/" 2>/dev/null); do [[ $pid != "$$" ]] && kill "$pid" 2>/dev/null; done; return 0; }
cleanup() { reap; if [[ -n ${GOJO_TEST_KEEP:-} ]]; then echo "kept $R" >&2; else { r_ok && rm -rf "$R"; }; fi; }
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT
unset GOJO_MCP_GATEWAY GOJO_MCP_PORT GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CATALOG GOJO_MCP_TOKEN_FILE \
  GOJO_MCP_MANIFEST GOJO_MCP_ARTIFACTS GOJO_MCP_ENV_FILE GOJO_MCP_CONSOLE GOJO_MCP_CLAUDE_CODE_URLS GOJO_MCP_SYNC_CLIENTS
python3 -I -c 'import sys, tomllib; sys.exit(sys.version_info < (3, 11))' 2>/dev/null \
  || { echo "profile-urls: needs Python 3.11 or newer (tomllib); skipping"; exit 0; }
# 0.38.1's engine, when git has it, for the "unchanged without --profile-name" checks.
if git -C "$SOURCE" cat-file -e 953999f:mcp/engine.py 2>/dev/null; then
  git -C "$SOURCE" show 953999f:mcp/engine.py > "$R/engine-0.38.1.py" || rm -f "$R/engine-0.38.1.py"
fi
cd "$R" || exit 1
python3 -I "$SOURCE/tests/profile_urls_test.py" "$R" 2>&1
