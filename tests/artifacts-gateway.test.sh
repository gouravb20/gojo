#!/bin/bash
# The gateway serves the workspace's artifacts folder read-only at /artifacts on
# the same port and under the same token as the MCP routes: Bearer or a scoped
# cookie, directory listings, index.html, no dotfiles, no symlinks, no traversal,
# sandboxed documents, and no token in the log. The engine runs directly on a
# free loopback port with an empty catalog.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-artifacts-gw.XXXXXX")
R=$(cd "$R" && pwd -P)
ENGINE_PID=""
cleanup() { [[ -n $ENGINE_PID ]] && kill "$ENGINE_PID" 2>/dev/null; rm -rf "$R"; }
trap cleanup EXIT
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; [[ -f $R/serve.out ]] && cat "$R/serve.out" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl missing; skipping"; exit 0; }
PY=$(command -v python3) || { echo "python3 missing; skipping"; exit 0; }

PORT=$("$PY" -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
URL=http://127.0.0.1:$PORT
ART=$R/art
mkdir -p "$ART/reports/q1" "$ART/.git" "$ART/site"
printf '<h1>front page</h1><script>1</script>\n' > "$ART/site/index.html"
printf '# notes\n' > "$ART/reports/notes.md"
printf '<p>q1</p>\n' > "$ART/reports/q1/summary.html"
printf 'secret\n' > "$ART/.git/config"
printf 'hidden\n' > "$ART/.hidden"
printf 'outside\n' > "$R/outside.txt"
ln -s "$R/outside.txt" "$ART/link.txt"
ln -s "$R" "$ART/reports/up"
printf '{"servers":{}}\n' > "$R/catalog.json"

"$PY" "$SOURCE/mcp/engine.py" --serve --catalog "$R/catalog.json" --log-dir "$R/log" --port "$PORT" --token-file "$R/token" \
  --no-sync-clients --no-env-file --artifacts "$ART" > "$R/serve.out" 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 50); do [[ -s $R/token ]] && curl -s -o /dev/null "$URL/" -H "Authorization: Bearer $(cat "$R/token")" && break; sleep 0.2; done
T=$(cat "$R/token")
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
A=(-H "Authorization: Bearer $T")

[[ $(code "$URL/artifacts/") == 401 ]] && ok 'no credential: 401' || fail 'unauthenticated request was served'
[[ $(code "${A[@]}" "$URL/artifacts/reports/notes.md") == 200 && $(curl -s "${A[@]}" "$URL/artifacts/reports/notes.md") == '# notes' ]] && ok 'a file is served with the Bearer token' || fail 'file not served'
curl -s -D "$R/h.txt" -o /dev/null "${A[@]}" "$URL/artifacts/reports/notes.md"; grep -qi '^content-type: text/markdown; charset=utf-8' "$R/h.txt" && grep -qi '^x-content-type-options: nosniff' "$R/h.txt" && ok 'content type, charset and nosniff are set' || { cat "$R/h.txt"; fail 'headers'; }
[[ $(code "${A[@]}" "$URL/artifacts/site") == 302 ]] && curl -s -D - -o /dev/null "${A[@]}" "$URL/artifacts/site" | grep -qi '^location: /artifacts/site/' && ok 'a directory without a slash redirects' || fail 'dir redirect'
curl -s "${A[@]}" "$URL/artifacts/site/" | grep -q 'front page' && ok 'index.html is served for a directory' || fail 'index.html'
curl -s -D "$R/h2.txt" -o /dev/null "${A[@]}" "$URL/artifacts/site/"; grep -qi '^content-security-policy: sandbox' "$R/h2.txt" && ok 'HTML is served sandboxed (opaque origin)' || { cat "$R/h2.txt"; fail 'CSP'; }
L=$(curl -s "${A[@]}" "$URL/artifacts/reports/")
grep -q 'q1/' <<<"$L" && grep -q 'notes.md' <<<"$L" && ! grep -q 'up' <<<"$(grep -o 'href="[^"]*"' <<<"$L" | grep -v '\.\./')" && ok 'a listing shows files and folders, not the symlink' || { echo "$L"; fail 'listing'; }
ROOT=$(curl -s "${A[@]}" "$URL/artifacts/")
! grep -q '\.git\|\.hidden\|link.txt' <<<"$ROOT" && grep -q 'reports/' <<<"$ROOT" && ok 'the root listing hides dotfiles and symlinks' || { echo "$ROOT"; fail 'root listing'; }
[[ $(code "${A[@]}" "$URL/artifacts/.git/config") == 404 && $(code "${A[@]}" "$URL/artifacts/.hidden") == 404 ]] && ok 'dotfiles and .git are never served' || fail 'dotfile served'
[[ $(code "${A[@]}" "$URL/artifacts/link.txt") == 404 && $(code "${A[@]}" "$URL/artifacts/reports/up/outside.txt") == 404 ]] && ok 'symlinks, to a file or to a folder, are not followed' || fail 'symlink followed'
[[ $(code --path-as-is "${A[@]}" "$URL/artifacts/../token") == 404 && $(code "${A[@]}" "$URL/artifacts/%2e%2e/token") == 404 && $(code "${A[@]}" "$URL/artifacts/reports/..%2f..%2ftoken") == 404 && $(code "${A[@]}" "$URL/artifacts/reports/%00") == 404 ]] \
  && ok 'traversal, encoded traversal and NUL are refused' || fail 'traversal served'
[[ $(code "${A[@]}" "$URL/artifacts/nothing-here") == 404 ]] && ok 'a missing file is 404' || fail 'missing'

# the browser path: ?token= sets a cookie scoped to /artifacts and redirects to the clean URL
curl -s -D "$R/login.txt" -o /dev/null "$URL/artifacts/reports/notes.md?token=$T"
grep -qi '^HTTP/1.1 302' "$R/login.txt" && grep -qi '^location: /artifacts/reports/notes.md\s*$' "$R/login.txt" && grep -qi "^set-cookie: gojo_artifacts=.*Path=/artifacts; HttpOnly; SameSite=Strict" "$R/login.txt" \
  && ok '?token= signs in: a scoped HttpOnly SameSite=Strict cookie and a redirect without the token' || { sed "s/$T/<T>/" "$R/login.txt"; fail 'login'; }
[[ $(code -H "Cookie: gojo_artifacts=$T" "$URL/artifacts/reports/notes.md") == 200 ]] && ok 'the cookie authorizes artifact requests' || fail 'cookie rejected'
[[ $(code -H "Cookie: gojo_artifacts=wrong" "$URL/artifacts/reports/notes.md") == 401 && $(code "$URL/artifacts/reports/notes.md?token=wrong") == 401 ]] && ok 'a wrong cookie or token is 401' || fail 'wrong credential accepted'
[[ $(code -H "Cookie: gojo_artifacts=$T" "$URL/") == 401 && $(code -H "Cookie: gojo_artifacts=$T" "$URL/manifest.json") == 401 ]] && ok 'the cookie opens nothing but /artifacts (MCP routes and the manifest still need the Bearer token)' || fail 'cookie reached the gateway'
[[ $(code "${A[@]}" -H 'Origin: http://evil.example' "$URL/artifacts/") == 403 && $(code "${A[@]}" -H 'Host: evil.example' "$URL/artifacts/") == 403 ]] && ok 'Origin and non-loopback Host are refused, as for the MCP routes' || fail 'origin/host policy'
curl -s "${A[@]}" "$URL/" | "$PY" -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("artifacts")=="/artifacts" else 1)' && ok 'the health document reports the artifacts mount' || fail 'health'
! grep -q "$T" "$R/log/custom-mcps.log" && grep -q 'token=<redacted>' "$R/log/custom-mcps.log" && ok 'the token is redacted from the request log' || fail 'token in log'

# without --artifacts nothing is mounted
kill "$ENGINE_PID"; wait "$ENGINE_PID" 2>/dev/null; ENGINE_PID=""
PORT2=$("$PY" -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
"$PY" "$SOURCE/mcp/engine.py" --serve --catalog "$R/catalog.json" --log-dir "$R/log2" --port "$PORT2" --token-file "$R/token" --no-sync-clients --no-env-file > "$R/serve2.out" 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT2/" -H "Authorization: Bearer $T" && break; sleep 0.2; done
[[ $(code -H "Authorization: Bearer $T" "http://127.0.0.1:$PORT2/artifacts/") == 404 ]] && ok 'without --artifacts the path is not served' || fail 'mounted without the flag'

# a catalog route named artifacts conflicts with the mount
kill "$ENGINE_PID"; wait "$ENGINE_PID" 2>/dev/null; ENGINE_PID=""
printf '{"servers":{"artifacts":{"url":"http://127.0.0.1:1/mcp"}}}\n' > "$R/conflict.json"
"$PY" "$SOURCE/mcp/engine.py" --serve --catalog "$R/conflict.json" --log-dir "$R/log3" --port "$PORT2" --token-file "$R/token" --no-sync-clients --no-env-file --artifacts "$ART" > "$R/serve3.out" 2>&1
grep -q "route named 'artifacts' conflicts" "$R/serve3.out" && ok "an MCP route named artifacts is refused when the mount is on" || { cat "$R/serve3.out"; fail 'route conflict'; }

# gojo side: the launch passes the folder, gojo artifacts url names the address, open refuses without a gateway
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_MCP_PORT="$PORT2"
mkdir -p "$HOME" "$R/ws/artifacts"
cp "$SOURCE/domain.example.json" "$R/ws/domain.json"; git -C "$R/ws" init -qb main
GOJO_WORKSPACE="$R/ws" node "$SOURCE/gojo.mjs" artifacts url > "$R/url.log" 2>&1
grep -Fq "http://127.0.0.1:$PORT2/artifacts/" "$R/url.log" && ! grep -q "$T" "$R/url.log" && ok 'gojo artifacts url prints the gateway address and no token' || { cat "$R/url.log"; fail 'artifacts url'; }
GOJO_WORKSPACE="$R/ws" node "$SOURCE/gojo.mjs" artifacts open > "$R/open.log" 2>&1 && fail 'artifacts open succeeded without a gateway'
grep -Fq 'the MCP gateway is not running' "$R/open.log" && ok 'gojo artifacts open asks for a running gateway' || { cat "$R/open.log"; fail 'artifacts open'; }
GOJO_WORKSPACE="$R/ws" node --input-type=module -e "
import { mcpTarget, artifactsServeDir } from '$SOURCE/src/mcp/control.mjs';
const ws = process.env.GOJO_WORKSPACE;
const args = mcpTarget(ws).serveArgs;
const i = args.indexOf('--artifacts');
if (i < 0 || args[i + 1] !== artifactsServeDir(ws)) process.exit(1);
" && ok 'the gateway launch carries --artifacts <the workspace artifacts folder>' || fail 'launch args'
rmdir "$R/ws/artifacts"
GOJO_WORKSPACE="$R/ws" node --input-type=module -e "
import { mcpTarget } from '$SOURCE/src/mcp/control.mjs';
process.exit(mcpTarget(process.env.GOJO_WORKSPACE).serveArgs.includes('--artifacts') ? 1 : 0);
" && ok 'without an artifacts folder the launch passes nothing' || fail 'artifacts passed without a folder'

echo "PASS: $pass artifacts-gateway tests"
