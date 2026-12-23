#!/bin/bash
# The gateway serves the workspace's artifacts folder read-only at /artifacts on
# the same port and under the same token as the MCP routes: Bearer or a browser
# session (never a raw-token cookie), directory listings, index.html, no dotfiles,
# no symlinks, no traversal, every response under the sandbox CSP, and no token in
# the log. The engine runs directly on a free loopback port with an empty catalog.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-artifacts-gw.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-artifacts-gw.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
ENGINE_PID=""
cleanup() { [[ -n $ENGINE_PID ]] && { kill "$ENGINE_PID" 2>/dev/null; wait "$ENGINE_PID" 2>/dev/null; }; { r_ok && rm -rf "$R"; }; }
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT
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

# every /artifacts response (file, listing, directory redirect, 404, 401) runs under
# the sandbox CSP with nosniff and no Cross-Origin-Resource-Policy (a sandboxed page
# has an opaque origin: CORP would block its own images, CSS and scripts)
ACSP="sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'"
s1() { local h; h=$(tr -d '\r' < "$1")
  [[ $(grep -ci '^content-security-policy:' <<<"$h") == 1 ]] && grep -qixF "content-security-policy: $ACSP" <<<"$h" \
    && grep -qixF 'x-content-type-options: nosniff' <<<"$h" && ! grep -qi '^cross-origin-resource-policy:' <<<"$h"; }
S1OK=1
mkdir -p "$ART/xml"   # XML family: a browser renders these as documents (XSLT can run script)
for f in feed.xml style.xsl feed.rss t.xslt; do printf '<?xml version="1.0"?><r/>\n' > "$ART/xml/$f"; done
for p in reports/notes.md reports/ reports nothing-here xml/ xml/feed.xml xml/style.xsl xml/feed.rss xml/t.xslt xml/missing.xml; do
  curl -s -D "$R/s1.h" -o /dev/null "${A[@]}" "$URL/artifacts/$p"; s1 "$R/s1.h" || { echo "/artifacts/$p:"; cat "$R/s1.h"; S1OK=0; }
done
curl -s -D "$R/s1.h" -o /dev/null "$URL/artifacts/reports/notes.md"; grep -q '^HTTP/1.1 401' "$R/s1.h" && s1 "$R/s1.h" || { echo '401:'; cat "$R/s1.h"; S1OK=0; }
[[ $S1OK == 1 ]] && ok 'file (incl. .xml .xsl .rss .xslt), listing, redirect, 404 and 401: one sandbox CSP, nosniff, no CORP' || fail 'artifacts response headers'

# the browser path: a legacy ?token= link (old CLIs) becomes a browser session, the
# same gojo_console cookie the console uses, on a script-free 200 page that moves
# on to the same URL without the token. No raw-token cookie is set or accepted.
curl -s -D "$R/login.txt" -o "$R/login.html" "$URL/artifacts/reports/notes.md?token=$T&x=1"
SID=$(sed -n 's/^[Ss]et-[Cc]ookie: gojo_console=\([^;]*\).*/\1/p' "$R/login.txt" | tr -d '\r' | head -1)
grep -q '^HTTP/1.1 200' "$R/login.txt" && ! grep -qi '^location:' "$R/login.txt" \
  && grep -Fq '<meta http-equiv="refresh" content="0;url=/artifacts/reports/notes.md?x=1">' "$R/login.html" \
  && ! grep -qi '<script' "$R/login.html" && ! grep -Fq "$T" "$R/login.html" && [[ -n $SID ]] \
  && grep -qi '^set-cookie: gojo_console=[^;]*; Path=/; HttpOnly; SameSite=Strict' "$R/login.txt" \
  && ! grep -qi '^set-cookie: gojo_artifacts=[^;]' "$R/login.txt" \
  && ok '?token= signs in: an HttpOnly SameSite=Strict session cookie, no token cookie, a script-free page on to the URL without the token' \
  || { sed "s/$T/<T>/g" "$R/login.txt" "$R/login.html"; fail 'login'; }
LH=$(tr -d '\r' < "$R/login.txt")
[[ $(grep -ci '^content-security-policy:' <<<"$LH") == 1 ]] && grep -qi "^content-security-policy: default-src 'none';.*frame-ancestors 'none'\$" <<<"$LH" \
  && grep -qixF 'x-content-type-options: nosniff' <<<"$LH" && grep -qixF 'x-frame-options: DENY' <<<"$LH" && ! grep -qi '^cross-origin-resource-policy:' <<<"$LH" \
  && ok "that page is the engine's own: one CSP (the console's, default-src 'none'), nosniff, DENY, no CORP" || { sed "s/$T/<T>/g" "$R/login.txt"; fail 'sign-in page headers'; }
S=(-H "Cookie: gojo_console=$SID")
[[ $(code "${S[@]}" "$URL/artifacts/reports/notes.md") == 200 ]] && ok 'the session cookie authorizes artifact requests' || fail 'session cookie rejected'
[[ $(code -H "Cookie: gojo_artifacts=$T" "$URL/artifacts/reports/notes.md") == 401 ]] && ok 'a raw-token gojo_artifacts cookie from an old engine is no longer accepted' || fail 'raw-token cookie accepted'
[[ $(code -H "Cookie: gojo_console=wrong" "$URL/artifacts/reports/notes.md") == 401 && $(code "$URL/artifacts/reports/notes.md?token=wrong") == 401 ]] && ok 'a wrong cookie or token is 401' || fail 'wrong credential accepted'
! curl -s "${S[@]}" "$URL/" | grep -q '"servers"' && [[ $(code "${S[@]}" "$URL/manifest.json") == 401 && $(code "${S[@]}" -X POST "$URL/__control/console-login") == 401 ]] \
  && ok 'the session opens neither the health document, the manifest nor the control API (they need the Bearer token)' || fail 'session reached the gateway'
[[ $(code "${A[@]}" -H 'Origin: http://evil.example' "$URL/artifacts/") == 403 && $(code "${A[@]}" -H 'Host: evil.example' "$URL/artifacts/") == 403 ]] && ok 'Origin and non-loopback Host are refused, as for the MCP routes' || fail 'origin/host policy'
curl -s "${A[@]}" "$URL/" | "$PY" -c 'import json,sys; sys.exit(0 if json.load(sys.stdin).get("artifacts")=="/artifacts" else 1)' && ok 'the health document reports the artifacts mount' || fail 'health'
! grep -q "$T" "$R/log/custom-mcps.log" && ! grep -q 'token=' "$R/log/custom-mcps.log" && ! grep -Fq 'reports/notes.md' "$R/log/custom-mcps.log" \
  && grep -Fq '"GET /artifacts/<?> HTTP/1.1"' "$R/log/custom-mcps.log" \
  && ok 'the request log holds neither the token nor any query or artifact path: artifact request lines are logged as /artifacts/<?>' \
  || { sed "s/$T/<T>/g" "$R/log/custom-mcps.log" | grep -v '^\s*$' | tail -20; fail 'token, query or artifact path in log'; }

# without --artifacts nothing is mounted
kill "$ENGINE_PID"; wait "$ENGINE_PID" 2>/dev/null; ENGINE_PID=""
PORT2=$("$PY" -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
"$PY" "$SOURCE/mcp/engine.py" --serve --catalog "$R/catalog.json" --log-dir "$R/log2" --port "$PORT2" --token-file "$R/token" --no-sync-clients --no-env-file > "$R/serve2.out" 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT2/" -H "Authorization: Bearer $T" && break; sleep 0.2; done
[[ $(code -H "Authorization: Bearer $T" "http://127.0.0.1:$PORT2/artifacts/") == 404 ]] && ok 'without --artifacts the path is not served' || fail 'mounted without the flag'

# a catalog route named artifacts no longer conflicts with the mount: the route
# is served at /mcp/artifacts only (its single-segment alias is disabled) and
# /artifacts stays the folder mount
kill "$ENGINE_PID"; wait "$ENGINE_PID" 2>/dev/null; ENGINE_PID=""
printf '{"servers":{"artifacts":{"command":["%s","%s","artifacts-route"]}}}\n' "$PY" "$SOURCE/tests/fixtures/fake_mcp_server.py" > "$R/conflict.json"
"$PY" "$SOURCE/mcp/engine.py" --serve --catalog "$R/conflict.json" --log-dir "$R/log3" --port "$PORT2" --token-file "$R/token" --no-sync-clients --no-env-file --artifacts "$ART" > "$R/serve3.out" 2>&1 &
ENGINE_PID=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT2/" -H "Authorization: Bearer $T" && break; sleep 0.2; done
! grep -q "conflicts" "$R/serve3.out" && kill -0 "$ENGINE_PID" 2>/dev/null && ok 'an MCP route named artifacts starts beside the mount' || { cat "$R/serve3.out"; fail 'route named artifacts refused'; }
INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
RPC=(-H "Authorization: Bearer $T" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')
curl -s "${RPC[@]}" -d "$INIT" "http://127.0.0.1:$PORT2/mcp/artifacts" | grep -q '"artifacts-route"' && ok 'the route named artifacts answers at /mcp/artifacts' || fail '/mcp/artifacts did not reach the route'
[[ $(curl -s -H "Authorization: Bearer $T" "http://127.0.0.1:$PORT2/artifacts/reports/notes.md") == '# notes' ]] && ok '/artifacts is still the folder mount' || fail 'mount shadowed by the route'
curl -s -D "$R/alias.h" -o "$R/alias.body" "${RPC[@]}" -d "$INIT" "http://127.0.0.1:$PORT2/artifacts"
! grep -q 'artifacts-route' "$R/alias.body" && ! grep -qi '^deprecation:' "$R/alias.h" && ok 'the reserved name has no legacy /artifacts alias' || { cat "$R/alias.h" "$R/alias.body"; fail 'legacy alias served for a reserved name'; }
curl -s -H "Authorization: Bearer $T" "http://127.0.0.1:$PORT2/" | "$PY" -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if "artifacts" in d["servers"] and d.get("artifacts")=="/artifacts" else 1)' && ok 'health lists the route and the mount' || fail 'health with a route named artifacts'
kill "$ENGINE_PID"; wait "$ENGINE_PID" 2>/dev/null; ENGINE_PID=""

# gojo side: the launch passes the folder, gojo artifacts url names the address, open refuses without a gateway
# no real browser, ever: open/xdg-open on PATH only record that they ran
mkdir -p "$R/bin"
for opener in open xdg-open; do printf '#!/bin/sh\necho "$0" >> "%s/opened.log"\nexit 0\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"; done
export PATH="$R/bin:$PATH"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_MCP_PORT="$PORT2"
export GOJO_CONFIG_HOME="$R/config" CODEX_HOME="$R/home/.codex"
mkdir -p "$HOME" "$R/ws/artifacts"
cp "$SOURCE/domain.example.json" "$R/ws/domain.json"; git -C "$R/ws" init -qb main
GOJO_WORKSPACE="$R/ws" node "$SOURCE/gojo.mjs" artifacts url > "$R/url.log" 2>&1
grep -Fq "http://127.0.0.1:$PORT2/artifacts/" "$R/url.log" && ! grep -q "$T" "$R/url.log" && ok 'gojo artifacts url prints the gateway address and no token' || { cat "$R/url.log"; fail 'artifacts url'; }
GOJO_WORKSPACE="$R/ws" node "$SOURCE/gojo.mjs" artifacts open > "$R/open.log" 2>&1 && fail 'artifacts open succeeded without a gateway'
grep -Fq 'the MCP gateway is not running' "$R/open.log" && [[ ! -e $R/opened.log ]] && ok 'gojo artifacts open asks for a running gateway' || { cat "$R/open.log"; fail 'artifacts open'; }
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
