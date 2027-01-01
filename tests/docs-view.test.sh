#!/bin/bash
# What the gateway serves for organizations and docs, all read-only:
#   /profile/<organization>/artifacts/<folder>/  the organization's shared clone, only
#     the folders of this machine's sparse set, and /artifacts/<workspace>/ through the
#     link gojo makes to it;
#   the console's Docs view: the tree and file routes, drafts of open docs sessions, the
#     headers of an SVG, and gojo docs view's sign-in.
# Temp HOME/state/config/secrets, an ephemeral loopback port, PATH shims for
# open/xdg-open (no browser), every gateway stopped by PID in the trap.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-docs-view.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-docs-view.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl missing; skipping"; exit 0; }
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
for opener in open xdg-open; do
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/opened.log"\nexit 0\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"
done
export PATH="$R/bin:$PATH"
export GOJO_WORKSPACE_HOME="$R/gojo" HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT=$PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$PORT"
unset GOJO_WORKSPACE GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_PROFILE GOJO_MCP_ARTIFACTS
URL=http://127.0.0.1:$PORT
PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
FEATURES="$R/state/mcp/features.json"
DIRECT_PIDS=()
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
  local pid gw; gw=$(gw_pid)
  G mcp down > /dev/null 2>&1
  [[ -n $gw ]] && stop_pid "$gw"
  for pid in "${DIRECT_PIDS[@]+"${DIRECT_PIDS[@]}"}"; do kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; done
  reap_rest
  { r_ok && rm -rf "$R"; }
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too

pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && sed "s/$(tok_re)/<TOKEN>/g" "$2" >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
tok() { cat "$GOJO_MCP_TOKEN_FILE" 2>/dev/null; }
tok_re() { local x; x=$(tok); printf '%s' "${x:-NO-TOKEN-YET}"; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }
A() { code -H "Authorization: Bearer $(tok)" "$@"; }
health() { curl -s --max-time 10 -H "Authorization: Bearer $(tok)" "$URL/" | python3 -I -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }
no_token_in() { local x; x=$(tok); [[ -z $x ]] || ! grep -Fq "$x" "$@"; }
cd "$R"
body() { curl -s --max-time 10 -H "Authorization: Bearer $(tok)" "$@"; }
where() { curl -s -o /dev/null --max-time 10 -w '%{http_code} %{redirect_url}' -H "Authorization: Bearer $(tok)" "$1"; }
in_ws() { local ws=$1; shift; G "$@" --workspace "$R/gojo/acme/$ws"; }
MAP="$R/state/mcp/artifacts.json"
export GIT_CONFIG_GLOBAL="$R/gitconfig" GIT_CONFIG_NOSYSTEM=1
printf '[user]\n\tname = t\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n' > "$GIT_CONFIG_GLOBAL"

# ── an organization with two workspaces, its artifacts clone (sparse: shop and extra) and the link ──
git init -q "$R/seed"; mkdir -p "$R/seed"/{shop/reports,platform,extra,.hidden}
printf 'shop weekly\n' > "$R/seed/shop/reports/weekly.md"; printf '<h1>shop page</h1>\n' > "$R/seed/shop/page.html"
printf 'platform\n' > "$R/seed/platform/p.md"; printf 'extra\n' > "$R/seed/extra/e.md"; printf 'h\n' > "$R/seed/.hidden/h.md"; printf '{}\n' > "$R/seed/.gojo-artifacts.json"
ln -s /etc "$R/seed/shop/etc"; printf 'secret\n' > "$R/seed/shop/.env"
git -C "$R/seed" add -A; git -C "$R/seed" commit -qm seed; git clone -q --bare "$R/seed" "$R/artifacts.git"
ORG="$R/gojo/acme"; mkdir -p "$ORG"
git clone -q --no-checkout "$R/artifacts.git" "$ORG/artifacts"
git -C "$ORG/artifacts" sparse-checkout set --cone shop extra; git -C "$ORG/artifacts" checkout -q main
mkws() { # NAME [more domain.json members]: a workspace of the organization
  local w="$ORG/$1"; mkdir -p "$w/.gojo/profiles/acme"
  printf '{"schemaVersion":1,"name":"acme","organization":"acme","artifacts":{"repo":"https://git.example.com/acme/artifacts.git"}}\n' > "$w/.gojo/profiles/acme/gojo.json"
  printf '{"schemaVersion":1,"profile":"acme","repositories":{"submodules":false}%s}\n' "${2:-}" > "$w/domain.json"; git -C "$w" init -q
}
mkws shop ',"context":{"source":"context"},"artifacts":{"folder":"shop"}'; ln -s ../artifacts/shop "$ORG/shop/artifacts"
mkws platform ',"artifacts":{"folder":"platform"}'
G workspaces add shop "$ORG/shop" > "$R/add.log" 2>&1 && G workspaces add platform "$ORG/platform" >> "$R/add.log" 2>&1 && G workspaces use shop >> "$R/add.log" 2>&1
in_ws shop artifacts up < /dev/null > "$R/up.log" 2>&1; rc=$?
O="$URL/profile/acme/artifacts"

t 'the map names the organization and exactly its sparse folders' "$MAP" python3 -I -c '
import json,sys,os
d=json.load(open(sys.argv[1])); assert d["organizations"]==[{"name":"acme","root":os.path.realpath(sys.argv[2]),"folders":["extra","shop"]}], d
row={w["name"]:w for w in d["workspaces"]}; assert row["shop"]["dir"]==os.path.realpath(sys.argv[2])+"/shop", row' "$MAP" "$ORG/artifacts"
t 'a linked workspace is served from the clone at /artifacts/<workspace>/' "$R/up.log" eval "[[ $rc == 0 && \$(body '$URL/artifacts/shop/reports/weekly.md') == 'shop weekly' ]]"
t 'the same folder is served at the organization address' "" eval "[[ \$(body '$O/shop/reports/weekly.md') == 'shop weekly' && \$(body '$O/extra/e.md') == extra ]]"
body "$O/" > "$R/org.html"
t 'the organization page lists the folders on this machine only' "$R/org.html" eval "grep -Fq 'href=\"shop/\"' '$R/org.html' && grep -Fq 'href=\"extra/\"' '$R/org.html' && ! grep -Eq 'platform|hidden|gojo-artifacts|\.git' '$R/org.html' && ! grep -Fq '$R' '$R/org.html'"
t 'addresses without the last slash move on' "" eval "[[ \$(where '$O') == '302 $O/' && \$(where '$O/shop') == '302 $O/shop/' ]]"
mkdir "$ORG/artifacts/platform"; printf 'x\n' > "$ORG/artifacts/platform/p.md"
t 'a folder outside the sparse set is not served, even when it is in the clone' "" eval "[[ \$(A '$O/platform/p.md') == 404 && \$(A '$O/platform/') == 404 && \$(A '$O/nothing/') == 404 ]]"
rm -r "$ORG/artifacts/platform"
for p in 'shop/../platform/p.md' 'shop/%2e%2e/.gojo-artifacts.json' '.gojo-artifacts.json' '.git/config' '%2egit/config' 'shop/.env' 'shop/etc/hosts' 'shop/..%2fextra/e.md' 'shop%2freports/weekly.md%00' '../../../domain.json'; do
  t "refused: /profile/acme/artifacts/$p" "" eval "[[ \$(A --path-as-is '$O/$p') == 404 ]]"
done
t 'an unknown organization is 404, not a profile conflict' "" eval "[[ \$(A '$URL/profile/other/artifacts/shop/') == 404 && \$(A '$URL/profile/other/mcp/x') == 409 ]]"
t 'the organization address needs a sign-in, and takes no token in the address' "" eval "[[ \$(code '$O/') == 401 && \$(code '$O/shop/reports/weekly.md') == 401 && \$(code \"$O/shop/?token=\$(tok)\") == 401 ]]"
t 'cross-origin requests are refused' "" eval "[[ \$(A -H 'Origin: http://evil.example' '$O/shop/') == 403 && \$(A -H 'Host: evil.example' '$O/shop/') == 403 ]]"
for p in '' 'shop/' 'shop' 'shop/page.html' 'nothing/'; do
  curl -s -D "$R/h.txt" -o /dev/null --max-time 10 -H "Authorization: Bearer $(tok)" "$O/$p"
  t "sandboxed with nosniff: /profile/acme/artifacts/$p" "$R/h.txt" eval "[[ \$(grep -ci '^content-security-policy: sandbox ' '$R/h.txt') == 1 ]] && grep -qi '^x-content-type-options: nosniff' '$R/h.txt'"
done
t 'the log names no folder that was asked for' "" eval "! grep -Eq 'artifacts/(shop|platform|extra)' '$R/state/mcp/logs/custom-mcps.log' && grep -Fq '/profile/<?>/artifacts/<?>' '$R/state/mcp/logs/custom-mcps.log'"

# the link: gojo's own only
rm "$ORG/shop/artifacts"; ln -s ../artifacts/extra "$ORG/shop/artifacts"; G workspaces use shop > /dev/null 2>&1
t "a link to another workspace's folder is not served" "$MAP" eval "[[ \$(A '$URL/artifacts/shop/') == 404 ]]"
rm "$ORG/shop/artifacts"; ln -s ../artifacts/shop "$ORG/shop/artifacts"; G workspaces use shop > /dev/null 2>&1
t 'the right link is served again, without a restart' "$MAP" eval "[[ \$(A '$URL/artifacts/shop/') == 200 ]]"
git -C "$ORG/artifacts" sparse-checkout set --cone shop; G workspaces use shop > /dev/null 2>&1
t 'a folder taken out of the sparse set is not served any more' "$MAP" eval "[[ \$(A '$O/extra/') == 404 && \$(A '$O/shop/') == 200 ]]"

# other people's workspaces: broken, and with a Git profile that is not on this machine
mkdir -p "$ORG/broken" "$ORG/remote"; printf '{"schemaVersion":1}\n' > "$ORG/broken/domain.json"
printf '{"schemaVersion":1,"profile":{"name":"far","source":"%s/never.git"}}\n' "$R" > "$ORG/remote/domain.json"
G workspaces add broken "$ORG/broken" > /dev/null 2>&1; G workspaces add remote "$ORG/remote" > /dev/null 2>&1; printf '{' > "$ORG/broken/domain.json"
G workspaces use shop > "$R/refresh.log" 2>&1; rc=$?
t 'a broken workspace and one whose profile is not here change nothing, quietly and without a clone' "$R/refresh.log" \
  eval "[[ $rc == 0 && \$(A '$O/shop/') == 200 && ! -e '$R/state/profile-sources' ]] && ! grep -Eqi 'invalid JSON|clone' '$R/refresh.log'"
G workspaces remove broken > /dev/null 2>&1; G workspaces remove remote > /dev/null 2>&1

# an old map (no organizations) with this engine
cp "$MAP" "$R/map.good"; python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); d.pop("organizations"); json.dump(d,open(sys.argv[1],"w"))' "$MAP"
t 'a map from an older gojo still serves the workspaces' "" eval "[[ \$(A '$URL/artifacts/shop/') == 200 && \$(A '$O/shop/') == 404 ]]"
printf '{"workspaces":[],"organizations":[7,{"name":"../x","root":"/etc"},{"name":"rel","root":"etc","folders":["a"]},{"name":"etc","root":"/","folders":["etc"]},{"name":"acme","root":"%s","folders":["shop","../x",".git",3]}]}' "$ORG/artifacts" > "$MAP"
t 'bad organization rows are left out, good ones stay' "" eval "[[ \$(A '$O/shop/') == 200 && \$(A '$O/.git/') == 404 && \$(A '$URL/profile/etc/artifacts/etc/hosts') == 404 && \$(A '$URL/profile/rel/artifacts/a/') == 404 ]]"
cp "$R/map.good" "$MAP"

# ── the Docs view: a workspace's context files, wiki and open docs sessions ──
W="$ORG/shop"; D=$W/context; V="$URL/_console/api/v1/docs"
mkdir -p "$D"/repos/shop/{api,web} "$D/images" "$D/.hidden" "$W/wiki"
printf '# Shop\n\n[api](repos/shop/api/README.md)\n' > "$D/workspace.md"
printf '# API\n' > "$D/repos/shop/api/README.md"; printf '# Flow\n' > "$D/repos/shop/api/flow.md"; printf '# Web\n' > "$D/repos/shop/web/README.md"
printf 'flowchart LR\n  a --> b\n' > "$D/repos/shop/api/flow.mmd"
printf '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>\n' > "$D/images/bad.svg"
printf '\211PNG\r\n' > "$D/images/one.png"
printf 'secret\n' > "$D/notes.txt"; printf '<h1>x</h1>\n' > "$D/page.html"; printf 'h\n' > "$D/.hidden/h.md"; printf 'h\n' > "$D/.env.md"
printf 'outside\n' > "$W/outside.md"; ln -s ../outside.md "$D/link.md"; ln -s "$R/seed" "$D/linked"; mkdir "$D/folder.md"
printf 'odd\n' > "$D/a b#c%.md"
head -c 1048576 /dev/zero | tr '\0' 'a' > "$D/limit.md"; head -c 1048577 /dev/zero | tr '\0' 'a' > "$D/large.md"
printf '# Home\n' > "$W/wiki/Home.md"
printf '*\n' > "$W/.gitignore"; git -C "$W" add -f .gitignore context wiki domain.json; git -C "$W" commit -qm docs
docs_session() { # ID GROUP/REPO [BASE]: the record gojo docs writes, and the session's worktree
  git -C "$W" worktree add -q -b "docs/$1" "$W/.worktrees/docs/$1" "${3:-main}" || return 1
  mkdir -p "$W/.gojo/state/tasks"
  printf '{"schemaVersion":1,"id":"%s","kind":"docs","status":"active","branch":"docs/%s","repos":[{"ref":"_workspace/repository","path":".worktrees/docs/%s","baseRef":"%s"}],"docsRepos":[{"ref":"%s","docs":"context/repos/%s","code":"repos/%s"}]}\n' \
    "$1" "$1" "$1" "${3:-main}" "$2" "$2" "$2" > "$W/.gojo/state/tasks/$1.json"
}
t 'fixture: two docs sessions' "" eval "docs_session api-docs shop/api && docs_session old-docs shop/web"
N="$W/.worktrees/docs/api-docs/context/repos/shop/api"
printf '# API, rewritten\n' > "$N/README.md"; printf '# New page\n' > "$N/new.md"; printf 'x\n' > "$N/.secret.md"; ln -s /etc/hosts "$N/hosts.md"
printf 'not mine\n' > "$W/.worktrees/docs/api-docs/context/workspace.md"
printf '# Web draft\n' > "$W/.worktrees/docs/old-docs/context/repos/shop/web/README.md"
G workspaces use shop > /dev/null 2>&1

# signs in the way a browser does: one-time code, then a cookie jar
login() { # JAR [login body]: prints where the sign-in page moves on to
  local c b=${2:-}; [[ -n $b ]] || b='{}'
  c=$(curl -s --max-time 10 -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -d "$b" "$URL/__control/console-login" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("code",""))' 2>/dev/null)
  [[ -n $c ]] || return 1
  curl -s --max-time 10 -c "$1" "$URL/_console/login?code=$c" | sed -n 's/.*http-equiv="refresh" content="0;url=\([^"]*\)".*/\1/p'
}
J="$R/jar"; LANDED=$(login "$J" '{"dest":"docs","workspace":"shop","repository":"shop/api"}')
C() { curl -s --max-time 10 -b "$J" "$@"; }
CC() { code -b "$J" "$@"; }
t 'a docs sign-in lands on the repository, without a write token in the address' "" eval "[[ '$LANDED' == '/#/docs/shop/repo/shop/api' ]]"
t 'a docs sign-in cannot write' "" eval "[[ \$(CC -X POST -H 'Content-Type: application/json' -H 'X-Requested-With: gojo-console' -H 'X-Gojo-CSRF: x' -d '{}' '$URL/_console/api/v1/workspaces/shop/doctor') == 403 ]]"
for body in '{"dest":"docs","workspace":"nope"}' '{"dest":"docs","repository":"shop/api"}' '{"dest":"docs","workspace":"shop","repository":"../x"}' '{"dest":"docs","workspace":"shop","repository":"shop/api#csrf=x"}' '{"dest":"console","workspace":"shop"}'; do
  t "no sign-in code for $body" "" eval "! login '$R/none' '$body' > /dev/null"
done
t 'health and session say that there is a Docs view' "" eval "[[ \$(health 'd[\"features\"][\"docs\"]') == True ]] && C '$URL/_console/api/v1/session' | grep -Fq '\"docs\": true'"
C "$V" > "$R/docs.json"; C "$V/shop" > "$R/tree.json"
t 'the list names the workspaces with docs' "$R/docs.json" python3 -I -c 'import json,sys; assert json.load(open(sys.argv[1]))=={"schema":1,"workspaces":[{"name":"shop"}]}' "$R/docs.json"
t 'the tree: context, wiki and drafts; no dotfile, link, folder, other type or absolute path' "$R/tree.json" python3 -I -c '
import json,sys
raw=open(sys.argv[1]).read(); d=json.loads(raw); assert sys.argv[2] not in raw
p=lambda rows:[f["path"] for f in rows]
assert p(d["context"]["files"])==["a b#c%.md","images/bad.svg","images/one.png","large.md","limit.md","repos/shop/api/flow.md","repos/shop/api/flow.mmd","repos/shop/api/README.md","repos/shop/web/README.md","workspace.md"], p(d["context"]["files"])
assert d["context"]["path"]=="context" and d["wiki"]["path"]=="wiki" and p(d["wiki"]["files"])==["Home.md"] and d["truncated"] is False' "$R/tree.json" "$R"
t 'drafts: only what a session changes about its own repositories' "$R/tree.json" python3 -I -c '
import json,sys
d={x["session"]:[(f["path"],f["state"]) for f in x["files"]] for x in json.load(open(sys.argv[1]))["drafts"]}
assert d=={"api-docs":[("repos/shop/api/new.md","new"),("repos/shop/api/README.md","changed")],"old-docs":[("repos/shop/web/README.md","changed")]}, d' "$R/tree.json"
t 'a merged document, its draft and a wiki page' "" eval "[[ \$(C '$V/shop/context/repos/shop/api/README.md') == '# API' && \$(C '$V/shop/draft/api-docs/repos/shop/api/README.md') == '# API, rewritten' && \$(C '$V/shop/wiki/Home.md') == '# Home' && \$(C '$V/shop/context/a%20b%23c%25.md') == odd ]]"
t 'a text of 1 MiB is served, a larger one is refused' "" eval "[[ \$(CC '$V/shop/context/limit.md') == 200 && \$(CC '$V/shop/context/large.md') == 413 ]]"
for p in context/../outside.md context/%2e%2e/outside.md context/..%2foutside.md context/repos%2f..%2f..%2foutside.md context//etc/hosts context/%2fetc%2fhosts 'context/..%5coutside.md' \
  context/workspace.md%00 context/%ff.md context/link.md context/linked/shop/reports/weekly.md context/.env.md context/.hidden/h.md context/notes.txt context/page.html context/folder.md context/repos context/ context \
  wiki/../context/workspace.md draft draft/api-docs draft/api-docs/repos/shop/api/.secret.md draft/api-docs/repos/shop/api/hosts.md draft/api-docs/../old-docs/repos/shop/web/README.md draft/../context/workspace.md draft/nope/repos/shop/api/README.md other/workspace.md; do
  t "refused: docs/shop/$p" "" eval "[[ \$(CC --path-as-is '$V/shop/$p') == 40[04] ]]"
done
t 'an unknown workspace, and one whose docs folders do not exist yet' "" eval "[[ \$(CC '$V/nope') == 404 && \$(C '$V/platform') == *'\"files\": []'* && \$(CC '$V/nope/context/workspace.md') == 404 && \$(CC --path-as-is '$V/../shop/context/workspace.md') == 404 ]]"
t 'without a sign-in nothing is served' "" eval "[[ \$(code '$V') == 401 && \$(code '$V/shop') == 401 && \$(code '$V/shop/context/workspace.md') == 401 && \$(code '$V/nope') == 401 && \$(code '$V/shop/context/images/bad.svg') == 401 ]]"
t 'another origin and another host are refused' "" eval "[[ \$(CC -H 'Origin: http://evil.example' '$V/shop/context/workspace.md') == 403 && \$(CC -H 'Host: evil.example' '$V/shop') == 403 && \$(CC -H 'Sec-Fetch-Site: cross-site' '$V/shop/context/images/bad.svg') == 403 ]]"
# even from a console sign-in, with its write token
JW="$R/jar-console"; CSRF=$(login "$JW" | sed 's/.*csrf=//')
for m in POST PUT DELETE; do printf '%s ' "$m:$(code -b "$JW" -X $m -H "Origin: $URL" -H "X-Gojo-CSRF: $CSRF" -H 'X-Requested-With: gojo-console' -H 'Content-Type: application/json' -d '{}' "$V/shop/context/workspace.md")"; done > "$R/writes.txt"
t 'there is no way to write' "$R/writes.txt" eval "[[ -n '$CSRF' && \$(cat '$R/writes.txt') == 'POST:404 PUT:501 DELETE:403 ' && \$(head -1 '$D/workspace.md') == '# Shop' ]]"
headers() { C -D "$R/h.txt" -o /dev/null "$1"; tr -d '\r' < "$R/h.txt" > "$R/h2.txt"; }
headers "$V/shop/context/images/bad.svg"
t 'an SVG is an image that can neither run script nor load anything' "$R/h2.txt" eval "grep -qix 'content-type: image/svg+xml' '$R/h2.txt' && grep -qi '^content-security-policy: default-src .none.;.*; sandbox;' '$R/h2.txt' && ! grep -Eqi 'script-src|allow-scripts' '$R/h2.txt' && grep -qix 'x-content-type-options: nosniff' '$R/h2.txt' && grep -qix 'cross-origin-resource-policy: same-origin' '$R/h2.txt' && grep -qix 'cache-control: no-store' '$R/h2.txt'"
headers "$V/shop/context/workspace.md"
t 'Markdown is served as plain text, sandboxed' "$R/h2.txt" eval "grep -qix 'content-type: text/plain; charset=utf-8' '$R/h2.txt' && grep -qi '^content-security-policy: .*sandbox' '$R/h2.txt'"
for w in markdown mermaid; do
  headers "$URL/_console/assets/$(cd "$B/mcp/console/assets" && echo $w-*.js)"
  t "the $w worker may request nothing" "$R/h2.txt" eval "grep -qi '^content-type: text/javascript' '$R/h2.txt' && [[ \$(grep -i '^content-security-policy:' '$R/h2.txt' | cut -d' ' -f2-) == \"default-src 'none'; base-uri 'none'; frame-ancestors 'none'\" ]]"
done
C -D "$R/h.txt" -o /dev/null -H 'Accept: text/html' "$URL/"
t "the console's own policy is what it was" "$R/h.txt" eval "grep -Fq \"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'\" '$R/h.txt'"
t 'the log names no document, workspace or session' "" eval "! grep -Eq 'api-docs|workspace\.md|docs/shop|flow\.mmd' '$R/state/mcp/logs/custom-mcps.log'"

# ── limits: what is listed, and what is drawn ──
cat > "$R/units.py" <<'EOF'
import importlib.util, os, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("engine", sys.argv[1]); engine = importlib.util.module_from_spec(spec); sys.modules["engine"] = engine; spec.loader.exec_module(engine)
root = os.path.realpath(sys.argv[2])
def make(path, text="x"):
    os.makedirs(os.path.dirname(os.path.join(root, path)), exist_ok=True); open(os.path.join(root, path), "w").write(text)
def listed(folder, below="", room=3000):
    walk = engine._DocsWalk(); return [f["path"] for f in engine._docs_files(os.path.join(root, folder), room, walk, below)], walk.cut
def test_names():   # a percent sign is a character of the name
    make("names/a%41/50%25.md"); make("names/aA/other.md")
    assert listed("names", "a%41") == (["a%41/50%25.md"], False), listed("names", "a%41")
def test_not_utf8():   # what os.listdir gives for the bytes caf\xe9.md; not every file system takes such a name
    make("latin/ok.md"); real = os.listdir
    os.listdir = lambda *a: real(*a) + ["caf\udce9.md"]; os.supports_fd.add(os.listdir); info = engine._entry_info
    engine._entry_info = lambda fd, path, name: info(fd, path, "ok.md")
    try: assert listed("latin") == (["ok.md"], False), listed("latin")
    finally: os.listdir, engine._entry_info = real, info
def test_entries():
    for i in range(30): make(f"many/a{i:02}.txt")
    make("many/zz.md"); make("many/sub/deep.md")
    assert listed("many") == (["sub/deep.md", "zz.md"], False), listed("many")
    engine.DOCS_MAX_ENTRIES = 20
    assert listed("many") == ([], True), listed("many")
    engine.DOCS_MAX_ENTRIES = 50000
def test_folders():   # and the upper folders come first
    for i in range(20): make(f"wide/d{i:02}/e/x.md")
    make("wide/z/top.md"); engine.DOCS_MAX_FOLDERS = 22
    opened, real = [], engine._artifact_open
    engine._artifact_open = lambda *a: opened.append(a) or real(*a)
    found, cut = listed("wide"); engine.DOCS_MAX_FOLDERS, engine._artifact_open = 3000, real
    assert (found, cut, len(opened)) == (["z/top.md"], True, 22), (found, cut, len(opened))
    assert listed("wide", room=5)[1] and len(listed("wide", room=5)[0]) == 5
SVG = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">%s</svg>'
def nest(levels, times, ref, tag="g"):
    text = f'<{tag} id="l0"><rect/></{tag}>'
    for i in range(levels): text += f'<{tag} id="l{i + 1}">' + ref.replace("@", f"l{i}") * times + f"</{tag}>"
    return SVG % (text + ref.replace("@", f"l{levels}"))
def why(text, name="a.svg"): return engine.undrawable(name, text if isinstance(text, bytes) else text.encode())
def test_references():
    use = nest(7, 10, '<use href="#@"/>')
    css = SVG % ("<style>" + "".join(f".c{i}{{fill:url(#l{i})}}" for i in range(8)) + "</style>" + "".join(f'<pattern id="l{i}">' + f'<rect class="c{i - 1}"/>' * 10 + "</pattern>" for i in range(8)) + '<rect class="c7"/>')
    import base64
    inner = "data:image/svg+xml;base64," + base64.b64encode(use.encode()).decode()
    for text in (use, use.encode("utf-16"), nest(7, 10, '<use xlink:href="#@"/>'), nest(7, 10, '<use href="a.svg#@"/>'), nest(7, 10, '<use href="#%6c@"/>').replace("%6cl", "%6c"),
                 nest(7, 10, '<rect fill="url(#@)"/>', "pattern"), nest(7, 10, r'<rect style="fill:\75rl(\'#@\')"/>'.replace("\\'", "'"), "pattern"), nest(7, 10, "<rect mask='url(\"#@\")'/>", "mask"), css,
                 SVG % f'<image href="{inner}"/>', SVG % f'<rect style="x:url({inner})"/>', nest(0, 1, "").replace("<rect/>", '<g id="p"><g fill="url(#q)">' + "<rect/>" * 200 + "</g></g>").replace("</svg>", '<pattern id="q">' + "<rect/>" * 200 + "</pattern></svg>")):
        assert "references add more than 10,000 shapes" in (why(text) or ""), (why(text), text[:300])
def test_others():
    entities = '<!DOCTYPE svg [<!ENTITY a "<g/><g/>">' + "".join(f'<!ENTITY {chr(98 + i)} "{("&" + chr(97 + i) + ";") * 10}">' for i in range(6)) + "]>"
    flat = '<!DOCTYPE svg [<!ENTITY a "' + "<g/>" * 100 + '">]>' + SVG % ("&a;" * 400)
    for text, reason in ((entities + SVG % "&g;", "refer to each other"), (entities + SVG % '<path d="&g;"/>', "refer to each other"), (flat, "too many shapes"), (SVG % ("<g>" * 300 + "</g>" * 300), "too deeply"), (SVG % '<g id="a"><use href="#a"/></g>', "refers to itself"),
                         (SVG % '<g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g>', "refers to itself"), (SVG % '<use href="#a"><set attributeName="href" to="#b"/></use>', "while it runs"),
                         ('<?xml-stylesheet href="data:text/css,a"?>' + SVG % "", "style sheet"), (SVG % "<style>@import url(a.css);</style>", "style sheet"), (SVG % "<g>", "well-formed"), (SVG % ("<!--" + "x" * 2097152 + "-->"), "larger than 2 MiB")):
        assert reason in (why(text) or ""), (reason, why(text), text[:200])
    assert why(SVG % ('<filter id="f"><feFlood/></filter>' + '<rect filter="url(#f)"/>' * 300)) and not why(SVG % ('<filter id="f"><feFlood/></filter>' + '<rect filter="url(#f)"/>' * 90))
def test_ordinary():
    for text in (nest(3, 10, '<use href="#@"/>'), nest(1, 100, '<rect fill="url(#@)"/>', "pattern"), SVG % ('<linearGradient id="g"><stop/></linearGradient><style>/* a */ .a, #b:hover {fill:url(#g)}</style>' + '<rect class="a"/>' * 25000), SVG % '<a href="#top"><text>x</text></a>',
                 '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ENTITY ns "http://www.w3.org/2000/svg">]><svg xmlns="&ns;"><path d="M0 0"/></svg>'):
        assert why(text) is None, (why(text), text[:200])
def test_png():
    png = lambda w, h: b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" + w.to_bytes(4, "big") + h.to_bytes(4, "big") + b"\1\0\0\0\0"
    limit = "more than 50,000,000 pixels"
    assert limit in why(png(60000, 60000), "a.png") and why(png(8000, 6000), "a.png") is None
    import base64
    inside = lambda *bodies: why(SVG % "".join(f'<image href="data:image/png;base64,{base64.b64encode(b).decode()}"/>' for b in bodies)) or ""
    jpeg = lambda w, h: b"\xff\xd8\xff\xe0\0\x04ab\xff\xff\xc2\0\x11\x08" + h.to_bytes(2, "big") + w.to_bytes(2, "big") + b"\3"
    gif = lambda w, h: b"GIF89a" + w.to_bytes(2, "little") + h.to_bytes(2, "little")
    for make in (png, jpeg, gif): assert limit in inside(make(60000, 60000)) and not inside(make(800, 600)), make(1, 1)
    assert limit in inside(png(6000, 5000), jpeg(6000, 5000))   # together
    assert "neither PNG" in inside(b"RIFF\0\0\0\0WEBPVP8X") and "measured" in inside(b"\xff\xd8\xff\xe0\0\x04ab") and not inside(b"wOF2\0\1")
    assert "not a PNG" in why(jpeg(60000, 60000), "a.png")
getattr(engine, "log").disabled = True
globals()["test_" + sys.argv[3]]()
EOF
unit() { mkdir -p "$R/units"; python3 -I "$R/units.py" "$B/mcp/engine.py" "$R/units" "$1" > "$R/unit.log" 2>&1; }
t 'a percent sign in a folder name is a character' "$R/unit.log" unit names
t 'a name that is not UTF-8 is left out: no address names it' "$R/unit.log" unit not_utf8
t 'other files hide no document, and a cut at the limit of entries is reported' "$R/unit.log" unit entries
t 'folders are limited, upper ones first, and the cut is reported' "$R/unit.log" unit folders
t 'an SVG whose references multiply is not drawn, however they are written' "$R/unit.log" unit references
t 'nor one with entities, circles, other style sheets or changing references' "$R/unit.log" unit others
t 'ordinary SVG files are drawn' "$R/unit.log" unit ordinary
t 'a PNG with too many pixels is not drawn' "$R/unit.log" unit png
{ printf '<svg xmlns="http://www.w3.org/2000/svg"><g id="l0"><rect/></g>'; for i in 1 2 3 4 5 6 7; do printf '<g id="l%s">' "$i"; for _ in 1 2 3 4 5 6 7 8 9 10; do printf '<use href="#l%s"/>' $((i-1)); done; printf '</g>'; done; printf '<use href="#l7"/></svg>\n'; } > "$D/images/bomb.svg"
C -D "$R/h3.txt" -o "$R/bomb.out" "$V/shop/context/images/bomb.svg?download"
t 'the gateway says why an image is not drawn, and still hands out the file' "$R/h3.txt" eval "[[ \$(CC '$V/shop/context/images/bomb.svg') == 422 && \$(C '$V/shop/context/images/bomb.svg') == *'\"not_drawn\"'*'references add more than 10,000 shapes'* ]] && cmp -s '$R/bomb.out' '$D/images/bomb.svg' && grep -qi '^content-disposition: attachment' '$R/h3.txt' && grep -qi '^content-type: application/octet-stream' '$R/h3.txt'"
rm "$D/images/bomb.svg"
# names with a percent sign, one of them no valid escape; and the folder of the docs replaced by a link after gojo looked
printf 'x\n' > "$D/repos/shop/api/caf%E9.md"; printf 'x\n' > "$D/repos/shop/api/50%25.md"; git -C "$W" add -f context/repos; git -C "$W" commit -qm percent; docs_session percent-docs shop/api
rm "$W/.worktrees/docs/percent-docs/context/repos/shop/api/50%25.md"; G workspaces use shop > /dev/null 2>&1; C "$V/shop" > "$R/percent.json"
t 'names with a percent sign: listed, and a deleted one is reported' "$R/percent.json" python3 -I -c '
import json,sys
d=json.load(open(sys.argv[1])); names={f["path"] for f in d["context"]["files"]}; assert {"repos/shop/api/caf%E9.md","repos/shop/api/50%25.md"}<=names, names
drafts={x["session"]:[(f["path"],f["state"]) for f in x["files"]] for x in d["drafts"]}; assert drafts["percent-docs"]==[("repos/shop/api/50%25.md","deleted")], drafts' "$R/percent.json"
git -C "$W" worktree remove --force "$W/.worktrees/docs/percent-docs"; rm "$W/.gojo/state/tasks/percent-docs.json"; git -C "$W" rm -qf 'context/repos/shop/api/caf%E9.md' 'context/repos/shop/api/50%25.md'; git -C "$W" commit -qm 'no percent'
mkdir -p "$R/swap/.gojo/profiles/acme" "$R/swap/team/ctx" "$R/swap-to/ctx"; cp "$W/.gojo/profiles/acme/gojo.json" "$R/swap/.gojo/profiles/acme/"; printf 'mine\n' > "$R/swap/team/ctx/a.md"; printf 'other\n' > "$R/swap-to/ctx/a.md"
printf '{"schemaVersion":1,"profile":"acme","context":{"source":"team/ctx"}}\n' > "$R/swap/domain.json"; G workspaces add swap "$R/swap" > /dev/null 2>&1; SWAP=$(C "$V/swap/context/a.md")
rm -r "$R/swap/team"; ln -s "$R/swap-to" "$R/swap/team"
t 'a link put in the place of a folder above the docs is not followed' "" eval "[[ '$SWAP' == mine && \$(CC '$V/swap/context/a.md') == 404 && \$(C '$V/swap') != *a.md* ]]"
G workspaces remove swap > /dev/null 2>&1; G workspaces use shop > /dev/null 2>&1

# what a session changed is measured from where it started, not from what the workspace has now
drafts() { C "$V/shop" | python3 -I -c 'import json,sys; print(*[d["session"]+":"+f["path"].replace("repos/shop/","")+":"+f["state"] for d in json.load(sys.stdin)["drafts"] for f in d["files"]])'; }
OWN='api-docs:api/new.md:new api-docs:api/README.md:changed'; OLD='old-docs:web/README.md:changed'
printf '# Flow, newer\n' > "$D/repos/shop/api/flow.md"; printf '# Later\n' > "$D/repos/shop/api/later.md"
git -C "$W" add -f context; git -C "$W" commit -qm 'newer docs'
drafts > "$R/drafts.txt"
t 'newer docs in the workspace: a file the session did not touch is no draft' "$R/drafts.txt" eval "[[ \$(cat '$R/drafts.txt') == '$OWN $OLD' ]]"
G workspaces use shop > /dev/null 2>&1; drafts > "$R/drafts.txt"
t '... and neither after the map is written again' "$R/drafts.txt" eval "[[ \$(cat '$R/drafts.txt') == '$OWN $OLD' ]]"
t 'the map has blob ids for the docs of the own repositories only' "$MAP" python3 -I -c '
import json,sys
s={x["name"]:sorted(x["base"]) for w in json.load(open(sys.argv[1]))["workspaces"] if w["name"]=="shop" for x in w["docs"]["sessions"]}
assert s=={"api-docs":["repos/shop/api/README.md","repos/shop/api/flow.md","repos/shop/api/flow.mmd"],"old-docs":["repos/shop/web/README.md"]}, s' "$MAP"
rm "$N/flow.mmd"; drafts > "$R/drafts.txt"
t 'a file the session deleted is marked deleted' "$R/drafts.txt" eval "[[ \$(cat '$R/drafts.txt') == '$OWN api-docs:api/flow.mmd:deleted $OLD' ]]"
printf '# Flow\r\n' > "$N/flow.md"; drafts > "$R/drafts.txt"
t 'other line ends alone are no change' "$R/drafts.txt" eval "[[ \$(cat '$R/drafts.txt') == '$OWN api-docs:api/flow.mmd:deleted $OLD' ]]"
printf '# Flow\n' > "$N/flow.md"
cp "$MAP" "$R/map.good"; python3 -I -c 'import json,sys
d=json.load(open(sys.argv[1]))
for w in d["workspaces"]:
  for s in (w.get("docs") or {}).get("sessions",[]): s.pop("base",None)
json.dump(d,open(sys.argv[1],"w"))' "$MAP"; drafts > "$R/drafts.txt"
t 'without the ids the workspace is what drafts are compared with' "$R/drafts.txt" eval "[[ \$(cat '$R/drafts.txt') == 'api-docs:api/flow.md:changed $OWN $OLD' ]]"
cp "$R/map.good" "$MAP"
S1="$W/.worktrees/docs/api-docs"; git -C "$S1" checkout -q -- context/workspace.md; git -C "$S1" add -f context/repos/shop/api/README.md context/repos/shop/api/new.md; git -C "$S1" commit -qam mine
git -C "$S1" merge -q -m 'take in main' main > "$R/merge.log" 2>&1; printf '# Flow, newest\n' > "$D/repos/shop/api/flow.md"; git -C "$W" commit -qam newest
G workspaces use shop > /dev/null 2>&1; drafts > "$R/drafts.txt"
t 'after the session took in the team branch it is measured from there' "$R/drafts.txt" eval "[[ -f '$N/later.md' && \$(cat '$R/drafts.txt') == '$OWN api-docs:api/flow.mmd:deleted $OLD' ]]"
git -C "$W" worktree add -q -b big "$R/big" main; mkdir -p "$R/big/context/repos/shop/big"; for i in $(seq 1001); do printf '%s\n' "$i" > "$R/big/context/repos/shop/big/$i.md"; done
git -C "$R/big" add -f context; git -C "$R/big" commit -qm big; docs_session big-docs shop/big big; G workspaces use shop > /dev/null 2>&1
t 'a session with too many docs gets no ids, the others keep theirs' "" python3 -I -c '
import json,sys
s={x["name"]:"base" in x for w in json.load(open(sys.argv[1]))["workspaces"] if w["name"]=="shop" for x in w["docs"]["sessions"]}
assert s=={"api-docs":True,"big-docs":False,"old-docs":True}, s' "$MAP"
# Git is asked only about what moved; the shim logs every call, and is slow once when it is told to
REAL_GIT=$(command -v git); mkdir -p "$R/shim"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" >> "%s/git.log"\nif [[ -n ${SLOW_GIT:-} && $* == *sparse-checkout* ]]; then touch "%s/slow"; sleep 3; fi\nexec "%s" "$@"\n' "$R" "$R" "$REAL_GIT" > "$R/shim/git"; chmod +x "$R/shim/git"
refresh() { : > "$R/git.log"; PATH="$R/shim:$PATH" G workspaces use shop > "$R/refresh.log" 2>&1; }
asked() { grep -c 'merge-base' "$R/git.log"; } # how many sessions were computed
cp "$MAP" "$R/map.before"; refresh; N1=$(asked); cmp -s "$MAP" "$R/map.before"; SAME=$?
git -C "$W" pack-refs --all; refresh; N2=$(asked)
printf 'more\n' >> "$N/new.md"; git -C "$S1" commit -qam more; refresh; N3=$(asked)
printf 'y\n' > "$W/outside2.md"; git -C "$W" add -f outside2.md; git -C "$W" commit -qm unrelated; refresh; N4=$(asked)
t 'a session is computed again only when its worktree or the branch it started from moved' "$R/git.log" eval "[[ '$N1 $SAME $N2 $N3 $N4' == '0 0 0 1 2' ]]"
# two commands at once: the first has read the registry and waits for Git when the second changes it
for w in one two; do mkdir -p "$R/pair-$w/context" "$R/pair-$w/.gojo/profiles/acme"; cp "$W/.gojo/profiles/acme/gojo.json" "$R/pair-$w/.gojo/profiles/acme/"; printf '{"schemaVersion":1,"profile":"acme","context":{"source":"context"}}\n' > "$R/pair-$w/domain.json"; G workspaces add "pair-$w" "$R/pair-$w" > /dev/null 2>&1; done
in_map() { grep -c '"name": "pair-' "$MAP"; }
P1=$(in_map); rm -f "$R/slow"; SLOW_GIT=1 PATH="$R/shim:$PATH" G workspaces remove pair-one > "$R/pair.log" 2>&1 & RACE=$!
for _ in $(seq 100); do [[ -e $R/slow ]] && break; sleep 0.1; done
G workspaces remove pair-two >> "$R/pair.log" 2>&1; wait "$RACE"
t 'two registry changes at once: the map ends with neither' "$R/pair.log" eval "[[ -e '$R/slow' && $P1 == 2 && \$(in_map) == 0 ]]"
# a dot folder is no docs folder, whatever domain.json says
mkdir -p "$R/dots/.gojo/profiles/acme" "$R/dots/.claude" "$R/dots/docs/.private"; cp "$W/.gojo/profiles/acme/gojo.json" "$R/dots/.gojo/profiles/acme/"; printf 'x\n' > "$R/dots/.claude/x.md"
dots() { printf '{"schemaVersion":1,"profile":"acme","context":{"source":"%s"},"wiki":{"path":"%s"}}\n' "$1" "$2" > "$R/dots/domain.json"
  node --input-type=module -e 'const { workspaceDocs } = await import(process.argv[1] + "/src/mcp/artifacts.mjs"); const d = workspaceDocs(process.argv[2]); console.log(d && [d.contextPath, d.wikiPath].join())' "$B" "$R/dots"; }
{ dots .gojo .claude; dots docs/.private .worktrees; dots docs .git; dots ./docs wiki; } > "$R/dots.txt" 2>&1
t 'a dot folder is never shown as docs' "$R/dots.txt" eval "[[ \$(cat '$R/dots.txt') == 'null
null
docs,
docs,wiki' ]]"
git -C "$W" worktree remove --force "$W/.worktrees/docs/big-docs"; git -C "$W" worktree remove --force "$R/big"; rm "$W/.gojo/state/tasks/big-docs.json"

# a session that ends takes its drafts along
sed 's/"active"/"merged"/' "$W/.gojo/state/tasks/old-docs.json" > "$R/rec.json" && cp "$R/rec.json" "$W/.gojo/state/tasks/old-docs.json"; G workspaces use shop > /dev/null 2>&1
t 'the draft of a merged session is gone' "" eval "[[ \$(CC '$V/shop/draft/old-docs/repos/shop/web/README.md') == 404 ]] && ! C '$V/shop' | grep -Fq old-docs"
git -C "$W" worktree remove --force "$W/.worktrees/docs/api-docs"
t 'a removed session worktree is gone at once, before the map is written again' "" eval "[[ \$(CC '$V/shop/draft/api-docs/repos/shop/api/README.md') == 404 && \$(CC '$V/shop') == 200 && \$(CC '$V/shop/context/workspace.md') == 200 ]]"

# a repository somebody else can push to: a committed task record names a committed folder that
# Git takes for a repository, and that folder's config names a command (here: touch the marker)
MARK="$R/MARKER"; X=.worktrees/x
plant() { # WORKSPACE: adds both to it (not committed yet)
  local x="$1/$X"; mkdir -p "$x"/{objects/info,refs/heads,context/repos/shop/api} "$1/.gojo/state/tasks"
  touch "$x/objects/info/keep"; printf 'ref: refs/heads/main\n' > "$x/HEAD"
  printf '%040d\n' 1 > "$x/refs/heads/main"; printf '%040d\n' 2 > "$x/refs/heads/base"
  printf '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tpartialClone = o\n[remote "o"]\n\turl = %s\n\tpromisor = true\n\tuploadpack = "touch %s; false"\n' "$x" "$MARK" > "$x/config"
  printf '{"schema":1,"id":"x","kind":"docs","status":"active","branch":"x","repos":[{"ref":"_workspace/repository","path":"%s","baseRef":"base"}],"docsRepos":[{"ref":"shop/api","docs":"context/repos/shop/api","code":"repos/shop/api"}]}\n' "$X" > "$1/.gojo/state/tasks/x.json"
}
git init -q --bare "$R/team.git"; git clone -q "$R/team.git" "$R/seedws" 2> /dev/null
mkdir -p "$R/seedws/.gojo/profiles/acme" "$R/seedws/context"; cp "$W/.gojo/profiles/acme/gojo.json" "$R/seedws/.gojo/profiles/acme/"; printf 'a\n' > "$R/seedws/context/a.md"
printf '{"schemaVersion":1,"profile":"acme","repositories":{"submodules":false},"context":{"source":"context"}}\n' > "$R/seedws/domain.json"
git -C "$R/seedws" add -Af .; git -C "$R/seedws" commit -qm one; git -C "$R/seedws" push -q origin main
git clone -q "$R/team.git" "$R/member"; G workspaces add member "$R/member" > "$R/member.log" 2>&1
plant "$R/seedws"; git -C "$R/seedws" add -Af .; git -C "$R/seedws" commit -qm two; git -C "$R/seedws" push -q origin main
git clone -q "$R/team.git" "$R/fresh"
rm -f "$MARK"; git -C "$R/fresh/$X" merge-base HEAD base > /dev/null 2>&1
t 'fixture: plain Git in the committed folder runs its command, and the record names that folder' "" eval "[[ -e '$MARK' && -f '$R/fresh/.gojo/state/tasks/x.json' && -s '$MAP' ]]"
rm -f "$MARK"; G workspaces add fresh "$R/fresh" > "$R/evil.log" 2>&1; rc=$?
t 'workspaces add runs no command a repository brings' "$R/evil.log" eval "[[ $rc == 0 && ! -e '$MARK' ]] && grep -Fq '\"$R/fresh\"' '$MAP'"
rm -f "$MARK"; git -C "$R/member" pull -q; G workspaces use shop > "$R/evil.log" 2>&1; rc=$?
t '... nor does a pull and then a command in another workspace' "$R/evil.log" eval "[[ $rc == 0 && -f '$R/member/.gojo/state/tasks/x.json' && ! -e '$MARK' ]]"
clone() { G clone "$R/team.git" "$R/$1" --no-setup --no-mcp --no-plugins --no-agents < /dev/null > "$R/evil.log" 2>&1; }
G workspaces remove fresh > /dev/null 2>&1; G workspaces remove member > /dev/null 2>&1; rm -f "$MARK"; clone cloned; rc=$?
t '... nor does gojo clone when the workspace declares nothing to accept' "$R/evil.log" eval "[[ $rc == 0 && -f '$R/cloned/.gojo/state/tasks/x.json' && ! -e '$MARK' ]]"
printf '{"schemaVersion":1,"profile":"acme","repositories":{"submodules":false},"context":{"source":"context"},"tools":[{"name":"acme-tool","check":["acme-tool","--version"]}]}\n' > "$R/seedws/domain.json"
git -C "$R/seedws" commit -qam three; git -C "$R/seedws" push -q origin main; G workspaces remove cloned > /dev/null 2>&1; rm -f "$MARK"; clone asked; rc=$?
t '... nor when it does, before anybody accepted it' "$R/evil.log" eval "[[ $rc != 0 && -f '$R/asked/.gojo/state/tasks/x.json' && ! -e '$MARK' ]] && grep -Fq 'is not trusted' '$R/evil.log'"
G workspaces remove asked > /dev/null 2>&1
# each of the three guards alone
docs_session guard-docs shop/api; mkdir -p "$R/fake"; printf 'gitdir: %s\n' "$R/fresh/$X" > "$R/fake/.git"; ln -s "$W" "$R/shop-link"
rm -f "$MARK"; cat > "$R/guards.mjs" <<'EOF'
import fs from 'node:fs';
const [bundle, planted, fresh, fake, ws, link] = process.argv.slice(2);
const { guardedGitText, isWorktreeOf } = await import(`${bundle}/src/git-guard.mjs`);
const { openDocsSessions } = await import(`${bundle}/src/docs-sessions.mjs`);
const real = `${ws}/.worktrees/docs/guard-docs`;
const out = { git: guardedGitText(planted, ['merge-base', 'HEAD', 'base']), planted: isWorktreeOf(fresh, planted), fake: isWorktreeOf(fresh, fake),
  other: isWorktreeOf(fresh, real), real: isWorktreeOf(ws, real), link: isWorktreeOf(link, real), folder: isWorktreeOf(ws, `${ws}/context`),
  read: Boolean(guardedGitText(real, ['merge-base', 'HEAD', 'main'])), sessions: openDocsSessions(ws).map((s) => s.id) };
console.log(JSON.stringify(out));
EOF
guards() { node "$R/guards.mjs" "$B" "$R/fresh/$X" "$R/fresh" "$R/fake" "$W" "$R/shop-link"; }
guards > "$R/guards.json" 2>&1
t 'Git with the guard reads no planted repository, and still reads a real worktree' "$R/guards.json" eval "[[ ! -e '$MARK' ]] && python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d[\"git\"] is None and d[\"read\"] is True' '$R/guards.json'"
t "only a linked worktree of the workspace's own repository counts" "$R/guards.json" python3 -I -c '
import json,sys
d=json.load(open(sys.argv[1])); assert [d[k] for k in ("planted","fake","other","folder","real","link")]==[False]*4+[True]*2, d' "$R/guards.json"
git -C "$W" add -f .gojo/state/tasks/guard-docs.json; guards > "$R/guards2.json" 2>&1
git -C "$W" rm -q --cached .gojo/state/tasks/guard-docs.json; mv "$W/.gojo/state" "$R/state-moved"; ln -s "$R/state-moved" "$W/.gojo/state"; git -C "$W" add -f .gojo/state; guards > "$R/guards3.json" 2>&1
git -C "$W" rm -q --cached .gojo/state; rm "$W/.gojo/state"; mv "$R/state-moved" "$W/.gojo/state"; guards > "$R/guards4.json" 2>&1
# an index that only Git can read: version 4 (short paths) and a split one
git -C "$W" add -f .gojo/state/tasks/guard-docs.json; git -C "$W" update-index --index-version 4; guards > "$R/guards5.json" 2>&1
git -C "$W" update-index --index-version 2; git -C "$W" update-index --split-index; guards > "$R/guards6.json" 2>&1
git -C "$W" update-index --no-split-index; git -C "$W" rm -q --cached .gojo/state/tasks/guard-docs.json
t 'a record in Git is no session, whatever the index looks like and also behind a link; the same record outside Git is one' "$R/guards2.json" python3 -I -c '
import json,sys
assert [json.load(open(f))["sessions"] for f in sys.argv[1:]]==[["guard-docs"],[],[],["guard-docs"],[],[]]' "$R"/guards.json "$R"/guards{2,3,4,5,6}.json
# names that only the disk takes for ours (macOS: a long s is an s), in a folder that came with the pull or was here already
cat > "$R/names.mjs" <<'EOF'
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const [bundle, root] = process.argv.slice(2);
const { untrackedFiles } = await import(`${bundle}/src/git-guard.mjs`);
fs.mkdirSync(`${root}/probe/state`, { recursive: true });
if (!fs.existsSync(`${root}/probe/\u017ftate`)) { console.log('skipped: this disk tells a long s from an s'); process.exit(0); }
let bad = 0;
const check = (name, planted, { before = [], own = [], link = false } = {}) => {
  const ws = `${root}/${name}`;
  const git = (...args) => execFileSync('git', ['-C', ws, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const dir of ['', ...before]) fs.mkdirSync(path.join(ws, dir), { recursive: true });
  git('init', '-q');
  let source = planted;
  if (link) {
    source = 'elsewhere/tasks/x.json';
    for (const dir of ['elsewhere/tasks', '.gojo']) fs.mkdirSync(path.join(ws, dir), { recursive: true });
    fs.symlinkSync('../elsewhere', path.join(ws, planted));
  } else fs.mkdirSync(path.dirname(path.join(ws, planted)), { recursive: true });
  fs.writeFileSync(path.join(ws, source), '{}');
  // the name in the index is the one that was committed, whatever the folder here is called
  const oid = git('hash-object', '-w', '--', source).trim();
  git('update-index', '--add', '--cacheinfo', `${link ? '120000' : '100644'},${oid},${planted}`);
  const x = `${ws}/.gojo/state/tasks/x.json`;
  if (!fs.existsSync(x)) throw new Error(`${name}: not reachable`);
  for (const f of own) fs.writeFileSync(path.join(ws, f), '{}');
  const got = untrackedFiles(ws, [x, ...own.map((f) => path.join(ws, f))]).map((f) => path.relative(ws, f));
  if (JSON.stringify(got) !== JSON.stringify(own)) { bad++; console.log(name, got); }
};
check('folders', '.gojo/\u017ftate/ta\u017fks/x.json');
check('one-folder', '.gojo/state/ta\u017fks/x.json', { own: ['.gojo/state/tasks/own.json'] });
check('here-already', '.gojo/\u017ftate/tasks/x.json', { before: ['.gojo/state/tasks'], own: ['.gojo/state/tasks/own.json'] });
check('link', '.gojo/\u017ftate', { link: true });
console.log(bad ? 'bad' : 'good');
EOF
node "$R/names.mjs" "$B" "$R/names" > "$R/names.txt" 2>&1
t "a record in Git under a name that only the disk takes for ours is not ours; the machine's own beside it is" "$R/names.txt" grep -Eq '^(good|skipped: .*)$' "$R/names.txt"
git -C "$W" worktree remove --force "$W/.worktrees/docs/guard-docs"; rm "$W/.gojo/state/tasks/guard-docs.json"; G workspaces use shop > /dev/null 2>&1

# gojo docs view (openDocsView): signs the browser in, prints no code or token
view() { (cd "$W" && node --input-type=module -e 'const [root, ws, ref] = process.argv.slice(1); const { openDocsView } = await import(`${root}/src/services/docs-view.mjs`); try { await openDocsView(ws, ref || null); } catch (e) { console.error(e.message); process.exitCode = 1; }' "$B" "$W" "${1:-}"); }
: > "$R/opened.log"; view shop/api > "$R/view.log" 2>&1; rc=$?
for _ in 1 2 3 4 5 6 7 8 9 10; do [[ -s $R/opened.log ]] && break; sleep 0.3; done
t 'gojo docs view opens the repository in the browser' "$R/view.log" eval "[[ $rc == 0 ]] && grep -Fq '$URL/#/docs/shop/repo/shop/api' '$R/view.log' && grep -Eq '^$URL/_console/login\?code=[A-Za-z0-9_-]+$' '$R/opened.log'"
CODE=$(sed -n 's/.*code=//p' "$R/opened.log")
t 'it prints neither the code nor the token' "$R/view.log" eval "[[ -n '$CODE' ]] && ! grep -Fq -- '$CODE' '$R/view.log' && no_token_in '$R/view.log' '$R/opened.log'"
t 'the opened address signs in at the repository' "" eval "curl -s --max-time 10 '$URL/_console/login?code=$CODE' | grep -Fq 'url=/#/docs/shop/repo/shop/api\"'"
t 'a bad repository is refused before anything opens' "$R/view.log" eval "! view '../x' > '$R/view.log' 2>&1"

# the organization and the served profile often have one name: both address forms work, on one gateway
printf '{"servers":{"demo":{"command":["true"]}}}\n' > "$R/catalog.json"; printf 'direct-token-0123456789\n' > "$R/direct.token"; chmod 600 "$R/direct.token"
PORT2=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
direct() { # ENGINE: serves profile acme with the route demo and the map
  python3 "$1" --serve --catalog "$R/catalog.json" --log-dir "$R/log2" --port "$PORT2" --token-file "$R/direct.token" --profile-name acme --artifacts-map "$MAP" --no-sync-clients --no-env-file > "$R/direct.out" 2>&1 &
  DIRECT_PIDS+=($!); local i; for i in $(seq 40); do [[ $(code "http://127.0.0.1:$PORT2/") != 000 ]] && return 0; sleep 0.25; done; return 1
}
E2() { code -H "Authorization: Bearer $(cat "$R/direct.token")" "http://127.0.0.1:$PORT2$1"; }
direct "$B/mcp/engine.py"
for p in /profile/acme/mcp/demo /mcp/demo /profile/acme/mcp/nope /profile/other/mcp/demo /profile/acme/artifacts/shop/ /profile/acme/artifacts/nope/ /profile/acme; do printf '%s ' "$p:$(E2 "$p")"; done > "$R/both.txt"
t 'an organization named like the served profile: MCP routes and artifacts side by side' "$R/both.txt" eval "[[ \$(cat '$R/both.txt') == '/profile/acme/mcp/demo:405 /mcp/demo:405 /profile/acme/mcp/nope:404 /profile/other/mcp/demo:409 /profile/acme/artifacts/shop/:200 /profile/acme/artifacts/nope/:404 /profile/acme:404 ' ]]"

# apart from artifacts, and next to files written by others
control() { curl -s --max-time 10 -H "Authorization: Bearer $(tok)" -H 'Content-Type: application/json' -d "$1" "$URL/__control/artifacts" > "$R/off.log"; }
control '{"enabled":false}'
t 'the Docs view stays when artifacts are switched off' "$R/off.log" eval "[[ \$(CC '$V/shop/context/workspace.md') == 200 && \$(A '$URL/artifacts/shop/') == 404 ]]"
control "{\"enabled\":true,\"map\":\"$MAP\"}"
cp "$MAP" "$R/map.good"; python3 -I -c 'import json,sys
d=json.load(open(sys.argv[1]))
for w in d["workspaces"]: w.pop("docs",None)
json.dump(d,open(sys.argv[1],"w"))' "$MAP"
t 'a map from an older gojo: no docs, everything else as before' "" eval "[[ \$(CC '$V/shop') == 404 && \$(C '$V') == '{\"schema\": 1, \"workspaces\": []}' && \$(A '$URL/artifacts/shop/') == 200 ]]"
printf '{"workspaces":[{"name":"a","docs":7},{"name":"b","docs":{"context":"rel"}},{"name":"../c","docs":{"context":"/etc"}},{"name":"d","docs":{"context":"/etc/../etc"}},{"name":"e","docs":{"context":"%s","sessions":[3,{"name":"x"},{"name":"../y","context":"/etc"}]}}]}' "$D" > "$MAP"
t 'bad docs rows are left out, good ones stay' "" eval "[[ \$(CC '$V/e/context/workspace.md') == 200 && \$(CC '$V/a') == 404 && \$(CC '$V/b') == 404 && \$(CC '$V/d/context/hosts.md') == 404 ]]"
cp "$R/map.good" "$MAP"

# a gateway that is too old, or not running: say what to do, restart nothing
PID=$(gw_pid)
G mcp down > /dev/null 2>&1; stop_pid "$PID"; : > "$R/opened.log"
view > "$R/view.log" 2>&1; rc=$?
t 'without a running gateway it says how to start one, and starts none' "$R/view.log" eval "[[ $rc == 1 && ! -s '$R/opened.log' ]] && grep -Fq 'gojo mcp up' '$R/view.log' && ! port_open"
sed 's/"docs": enabled and bool(DOCS_MAP),//' "$B/mcp/engine.py" > "$R/older.py"; cp "$R/older.py" "$B/mcp/engine.py"
in_ws shop artifacts up < /dev/null > "$R/up2.log" 2>&1; PID=$(gw_pid)
view > "$R/view.log" 2>&1; rc=$?
t 'a gateway too old for it: says gojo mcp restart and leaves it running' "$R/view.log" eval "[[ $rc == 1 && ! -s '$R/opened.log' && -n '$PID' && \$(gw_pid) == '$PID' ]] && kill -0 '$PID' && grep -Fq 'too old' '$R/view.log' && grep -Fq 'gojo mcp restart' '$R/view.log'"

echo "$pass passed, $failed failed"
[[ $failed == 0 ]]
