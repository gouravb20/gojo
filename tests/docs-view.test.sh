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

echo "$pass passed, $failed failed"
[[ $failed == 0 ]]
