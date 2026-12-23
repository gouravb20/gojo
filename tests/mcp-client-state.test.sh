#!/bin/bash
# Per-client MCP intent (plan 2.4): gojo mcp enable|disable <name...> [--client ID]
# keeps a denylist in the git-ignored domain.local.json (mcp.clients), client
# sync removes only gojo-owned entries for disabled routes, the choice survives
# gojo sync and gojo mcp use --reset, it never changes the trust surface, and
# gojo mcp clients --status [--json] reports intent against reality. Also the
# Claude Code URL style: /profile/<profile>/mcp/<name> by default (0.39.0), /mcp/<name>
# and legacy /<name> entries upgraded in place, GOJO_MCP_CLAUDE_CODE_URLS=mcp|legacy
# as the escape hatches.
# Temp HOME/state/config/secrets/CLAUDE_CONFIG_DIR/CODEX_HOME, an ephemeral
# port that nothing listens on, no gateway process, no network.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-client-state.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-client-state.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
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
trap 'reap_rest; { r_ok && rm -rf "$R"; }' EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT  # so the EXIT trap runs on a signal too
B=$R/bundle; mkdir -p "$B" "$R/home"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token" GOJO_WORKSPACE="$R/ws"
GOJO_MCP_PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$GOJO_MCP_PORT"
unset GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_PROFILE
BASE=$GOJO_MCP_GATEWAY
W=$GOJO_WORKSPACE; P="$W/.gojo/profiles/cs"; L="$W/domain.local.json"
mkdir -p "$P" "$HOME/.cursor" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR"
case $(uname -s) in
  Darwin) D="$HOME/Library/Application Support/Claude/claude_desktop_config.json" ;;
  *) D="$XDG_CONFIG_HOME/Claude/claude_desktop_config.json" ;;
esac
mkdir -p "$(dirname "$D")"
K="$W/.mcp.json"; C="$HOME/.cursor/mcp.json"; X="$CODEX_HOME/config.toml"
CANARY=canary-client-state-secret-4e9b
printf '%s\n' '{"schemaVersion":1,"name":"cs","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}' > "$P/gojo.json"
printf '%s\n' '{"servers":{"alpha":{"url":"http://example.invalid/a","requiredEnv":["ALPHA_KEY"]},"beta":{"url":"http://example.invalid/b"},"gamma":{"url":"http://example.invalid/c"}}}' > "$P/mcp-catalog.json"
printf '%s\n' '{"schemaVersion":1,"profile":"cs","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["alpha","beta","gamma"]}}' > "$W/domain.json"
printf '{"ALPHA_KEY":"%s"}\n' "$CANARY" > "$GOJO_SECRETS_FILE"
printf '%s\n' '{"mcpServers":{}}' > "$D"
printf '# keep this comment\nmodel = "keep-model"\n[mcp_servers.manual]\ncommand = "manual-server"\n' > "$X"
git -C "$W" init -q

HAVE_TOML=0; python3 -I -c 'import tomllib' 2>/dev/null && HAVE_TOML=1
G() { node "$B/gojo.mjs" "$@"; }
pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && sed "s/$CANARY/<CANARY>/g" "$2" >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
SUM() { if [[ -f $1 ]]; then shasum "$1" | cut -d" " -f1; else echo missing; fi; }
# routes_in FILE: the gateway-owned route names a client config lists, comma-joined
routes_in() {
  python3 -I - "$1" "$BASE" <<'PY'
import json, os, sys
f, base = sys.argv[1], sys.argv[2]
if not os.path.exists(f):
    print(""); sys.exit(0)
if f.endswith(".toml"):
    import tomllib
    d = tomllib.load(open(f, "rb")).get("mcp_servers", {})
else:
    d = json.load(open(f)).get("mcpServers", {})
def url(v):
    if isinstance(v, dict):
        return v.get("url") or (v.get("args") or [""])[-1]
    return ""
print(",".join(sorted(n for n, v in d.items() if str(url(v)).startswith(base))))
PY
}
url_of() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["mcpServers"][sys.argv[2]]["url"])' "$1" "$2"; }
local_json() { python3 -I -c 'import json,sys,os; f=sys.argv[1]; print(json.dumps(json.load(open(f)), sort_keys=True, separators=(",",":")) if os.path.exists(f) else "missing")' "$L"; }
digest() { G trust --show --json --workspace "$W" 2>/dev/null | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["surfaceDigest"])'; }
no_canary() { ! grep -rFq "$CANARY" "$@"; }
codex_ok() { [[ $HAVE_TOML == 1 ]] && [[ $(routes_in "$X") == "$1" ]] || [[ $HAVE_TOML == 0 ]]; }
cd "$R"

G trust --workspace "$W" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; exit 1; }
G mcp clients > "$R/base.log" 2>&1
t 'baseline: every selected route in every client' "$R/base.log" \
  eval '[[ $(routes_in "$K") == alpha,beta,gamma && $(routes_in "$C") == alpha,beta,gamma && $(routes_in "$D") == alpha,beta,gamma ]] && codex_ok alpha,beta,gamma'
t 'Claude Code entries use /profile/<profile>/mcp/<name> by default' "$K" eval '[[ $(url_of "$K" alpha) == "$BASE/profile/cs/mcp/alpha" ]]'
DIGEST0=$(digest)
t 'trust --show --json reports a surface digest' "" eval '[[ -n $DIGEST0 ]]'

# 1. disable one route for one client
G mcp disable alpha --client cursor > "$R/d1.log" 2>&1; rc=$?
t 'mcp disable alpha --client cursor succeeds' "$R/d1.log" eval '[[ $rc == 0 ]]'
t 'domain.local.json holds exactly the denylist' "$L" eval "[[ \$(local_json) == '{\"mcp\":{\"clients\":{\"cursor\":{\"disabled\":[\"alpha\"]}}}}' ]]"
t 'Cursor loses alpha; Claude Code, Desktop and Codex keep it' "$R/d1.log" \
  eval '[[ $(routes_in "$C") == beta,gamma && $(routes_in "$K") == alpha,beta,gamma && $(routes_in "$D") == alpha,beta,gamma ]] && codex_ok alpha,beta,gamma'
t 'the command says what it changed and that it is machine-local' "$R/d1.log" \
  eval "grep -q 'disabled alpha' '$R/d1.log' && grep -Fq 'domain.local.json' '$R/d1.log'"
t 'the shared domain.json is untouched' "" eval "grep -Fq '\"servers\":[\"alpha\",\"beta\",\"gamma\"]' '$W/domain.json' && ! grep -q clients '$W/domain.json'"
DIGEST1=$(digest)
t 'a client toggle does not change the trust surface digest' "" eval '[[ -n $DIGEST1 && $DIGEST1 == "$DIGEST0" ]]'
G mcp clients < /dev/null > "$R/gated.log" 2>&1; rc=$?
t 'a gated command still runs without a re-trust prompt after the toggle' "$R/gated.log" \
  eval "[[ $rc == 0 ]] && ! grep -qi 'not trusted\|changed since' '$R/gated.log'"
t 'a re-sync keeps the per-client choice' "$R/gated.log" eval '[[ $(routes_in "$C") == beta,gamma ]]'
MAN="$R/state/mcp/manifest.json"
t 'the manifest carries the workspace name and per-client intent' "$MAN" python3 -I - "$MAN" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
by = {s["name"]: s for s in m["servers"]}
assert isinstance(m.get("workspace"), dict) and m["workspace"].get("name"), m.get("workspace")
assert by["alpha"]["clients"] == {"claude-code": True, "cursor": False, "claude-desktop": True, "codex": True}, by["alpha"]
assert by["beta"]["clients"]["cursor"] is True
PY

# 2. comma list, upper case, idempotence
G mcp disable beta --client CURSOR,codex > "$R/d2.log" 2>&1; rc=$?
t '--client takes a comma list, case-insensitively' "$R/d2.log" \
  eval "[[ $rc == 0 ]] && [[ \$(local_json) == '{\"mcp\":{\"clients\":{\"codex\":{\"disabled\":[\"beta\"]},\"cursor\":{\"disabled\":[\"alpha\",\"beta\"]}}}}' ]]"
t 'Codex loses beta (TOML table removed, rest of the file kept)' "$X" \
  eval "codex_ok alpha,gamma && grep -Fq '# keep this comment' '$X' && grep -Fq 'keep-model' '$X' && grep -Fq 'mcp_servers.manual' '$X'"
cp "$L" "$R/local.before"
G mcp disable beta --client cursor > "$R/d3.log" 2>&1; rc=$?
t 'disabling again is a no-op that says so' "$R/d3.log" eval "[[ $rc == 0 ]] && cmp -s '$L' '$R/local.before' && grep -q 'already disabled' '$R/d3.log'"

# 3. a hand-made entry with the same name is never removed
python3 -I - "$D" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["mcpServers"]["gamma"] = {"command": "my-own-gamma", "args": ["--stdio"]}
json.dump(d, open(sys.argv[1], "w"), indent=2)
PY
cp "$D" "$R/desktop.before"
G mcp disable gamma --client claude-desktop > "$R/d4.log" 2>&1; rc4=$?
t 'disable keeps a hand-made entry with the same name' "$R/d4.log" \
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["mcpServers"]["gamma"]=={"command":"my-own-gamma","args":["--stdio"]}, d' "$D"
t 'and reports it as kept (not written by gojo)' "$R/d4.log" eval "grep -i 'kept' '$R/d4.log' | grep -q gamma"
echo "# disable with a hand-made entry exited $rc4"
t 'the other gojo entries in that file are untouched' "$D" eval '[[ $(routes_in "$D") == alpha,beta ]]'

# 4. the choice survives gojo sync and gojo mcp use / --reset
cp "$L" "$R/local.before"
G sync --no-plugins --no-mcp --no-agents --workspace "$W" < /dev/null > "$R/sync.log" 2>&1; rc=$?
t 'gojo sync --no-mcp runs' "$R/sync.log" eval "[[ $rc == 0 ]]"
t 'gojo sync never rewrites the per-client denylist' "$R/sync.log" cmp -s "$L" "$R/local.before"
# (the fixture never synced before step 4; sync writes the workspace .gitignore)
t 'after a sync, git ignores domain.local.json' "" git -C "$W" check-ignore -q domain.local.json
G mcp use alpha beta gamma < /dev/null > "$R/use.log" 2>&1
t 'gojo mcp use keeps mcp.clients beside the new selection' "$L" python3 -I - "$L" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["mcp"]["servers"] == ["alpha", "beta", "gamma"], d
assert d["mcp"]["clients"]["cursor"]["disabled"] == ["alpha", "beta"], d
PY
G mcp use --reset < /dev/null > "$R/reset.log" 2>&1
t 'gojo mcp use --reset drops the selection but keeps mcp.clients' "$L" python3 -I - "$L" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert "servers" not in d.get("mcp", {}), d
assert d["mcp"]["clients"]["cursor"]["disabled"] == ["alpha", "beta"], d
PY

# 5. re-enable restores; enable/disable with no --client means every client
G mcp enable alpha beta --client cursor > "$R/e1.log" 2>&1; rc=$?
t 'mcp enable restores the routes in Cursor' "$R/e1.log" eval "[[ $rc == 0 ]] && [[ \$(routes_in '$C') == alpha,beta,gamma ]] && [[ \$(url_of '$C' alpha) == '$BASE/profile/cs/mcp/alpha' ]]"
t 'an emptied client list leaves no key behind' "$L" python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert "cursor" not in d["mcp"]["clients"], d' "$L"
G mcp disable gamma > "$R/all-off.log" 2>&1
t 'disable without --client removes gojo entries from every client' "$R/all-off.log" \
  eval '[[ $(routes_in "$K") == alpha,beta && $(routes_in "$C") == alpha,beta && $(routes_in "$D") == alpha,beta ]] && codex_ok alpha'
t '... and denylists it for all four clients' "$L" python3 -I - "$L" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))["mcp"]["clients"]
for c in ("claude-code", "cursor", "claude-desktop", "codex"):
    assert "gamma" in d[c]["disabled"], (c, d)
PY
G mcp enable gamma beta > "$R/all-on.log" 2>&1
t 'enable without --client re-registers everywhere' "$R/all-on.log" \
  eval '[[ $(routes_in "$K") == alpha,beta,gamma && $(routes_in "$C") == alpha,beta,gamma ]] && codex_ok alpha,beta,gamma'
t 'the hand-made Desktop entry is still the user'"'"'s after enable (reported, not overwritten)' "$R/all-on.log" \
  python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d["mcpServers"]["gamma"]["command"]=="my-own-gamma"' "$D"
python3 -I - "$D" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d["mcpServers"].pop("gamma"); json.dump(d, open(sys.argv[1], "w"))
PY
G mcp clients > /dev/null 2>&1
t 'no denylist entry is left after enabling everything' "$L" eval "[[ \$(local_json) == missing || \$(local_json) == '{}' ]] || ! grep -q clients '$L'"

# 6. mcp clients --status [--json]: read-only intent vs reality
G mcp disable alpha --client cursor > /dev/null 2>&1
python3 -I - "$C" "$BASE" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
d["mcpServers"]["alpha"] = {"url": sys.argv[2] + "/mcp/alpha"}
json.dump(d, open(sys.argv[1], "w"))
PY
SUMS=$(for f in "$K" "$C" "$D" "$X" "$L"; do SUM "$f"; done)
G mcp clients --status --json > "$R/status.json" 2> "$R/status.err"; rc=$?
t 'mcp clients --status --json exits 0' "$R/status.err" eval "[[ $rc == 0 ]]"
t '--status --json: enabled intent and registered reality per client' "$R/status.json" python3 -I - "$R/status.json" "$W" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["schema"] == 1 and d["workspace"]["path"] == sys.argv[2], d.get("workspace")
assert [c["id"] for c in d["clients"]] == ["claude-code", "cursor", "claude-desktop", "codex"]
by = {s["name"]: s for s in d["servers"]}
assert sorted(by) == ["alpha", "beta", "gamma"], by.keys()
assert by["alpha"]["enabled"]["cursor"] is False and by["alpha"]["registered"]["cursor"] is True, by["alpha"]
assert by["alpha"]["enabled"]["claude-code"] is True and by["alpha"]["registered"]["claude-code"] is True
assert by["beta"]["enabled"]["cursor"] is True
PY
G mcp clients --status > "$R/status.txt" 2>&1; rc=$?
t '--status prints the matrix and flags the drift' "$R/status.txt" eval "[[ $rc == 0 ]] && grep -q 'still listed' '$R/status.txt' && grep -q 'Cursor' '$R/status.txt'"
t '--status and --json write nothing' "" eval '[[ "$(for f in "$K" "$C" "$D" "$X" "$L"; do SUM "$f"; done)" == "$SUMS" ]]'
G mcp clients > "$R/repair.log" 2>&1
t 'a plain sync removes the stale gojo entry the denylist excludes' "$R/repair.log" eval '[[ $(routes_in "$C") == beta,gamma ]]'

# 7. validation: nothing is written on a bad request
cp "$L" "$R/local.before"; SUMS=$(for f in "$K" "$C" "$D" "$X"; do SUM "$f"; done)
G mcp disable alpha --client vscode > "$R/v1.log" 2>&1; rc=$?
t 'an unknown client id fails and names the valid ones' "$R/v1.log" eval "[[ $rc != 0 ]] && grep -q 'vscode' '$R/v1.log' && grep -q 'claude-desktop' '$R/v1.log'"
G mcp disable nope-route --client cursor > "$R/v2.log" 2>&1; rc=$?
t 'a route the workspace does not select fails' "$R/v2.log" eval "[[ $rc != 0 ]] && grep -q 'nope-route' '$R/v2.log'"
G mcp disable --client cursor > "$R/v3.log" 2>&1; rc=$?
t 'no route name is a usage error' "$R/v3.log" eval "[[ $rc != 0 ]] && grep -qi 'usage\|name at least one' '$R/v3.log'"
G mcp enable _hidden > "$R/v4.log" 2>&1; rc=$?
t 'an invalid route name fails' "$R/v4.log" eval "[[ $rc != 0 ]]"
t 'failed toggles wrote nothing' "" eval 'cmp -s "$L" "$R/local.before" && [[ "$(for f in "$K" "$C" "$D" "$X"; do SUM "$f"; done)" == "$SUMS" ]]'
for doc in '{"mcp":{"clients":{"vscode":{"disabled":[]}}}}' '{"mcp":{"clients":{"cursor":{"disabled":"alpha"}}}}' \
           '{"mcp":{"clients":{"cursor":{"enabled":["alpha"]}}}}' '{"mcp":{"clients":{"cursor":{"disabled":["bad name"]}}}}' \
           '{"mcp":{"clients":["cursor"]}}'; do
  printf '%s\n' "$doc" > "$L"
  # gojo status loads the domain (and so validates domain.local.json)
  G status --workspace "$W" > "$R/v5.log" 2>&1; rc=$?
  t "domain.local.json validation refuses $doc" "$R/v5.log" eval "[[ $rc != 0 ]] && grep -Fq 'domain.local.json' '$R/v5.log' && grep -Fq 'mcp.clients' '$R/v5.log'"
done
cp "$R/local.before" "$L"

# 8. Claude Code URL style
printf '%s\n' "{\"mcpServers\":{\"alpha\":{\"type\":\"http\",\"url\":\"$BASE/alpha\"},\"mine\":{\"type\":\"http\",\"url\":\"https://example.invalid/mine\"}}}" > "$K"
G mcp clients > "$R/upgrade.log" 2>&1; rc=$?
t 'a legacy /<name> Claude Code entry is upgraded in place, not a conflict' "$R/upgrade.log" \
  eval "[[ $rc == 0 ]] && ! grep -q 'conflicting' '$R/upgrade.log' && [[ \$(url_of '$K' alpha) == '$BASE/profile/cs/mcp/alpha' ]]"
t 'a foreign Claude Code entry survives the upgrade' "$K" eval "[[ \$(url_of '$K' mine) == 'https://example.invalid/mine' ]]"
GOJO_MCP_CLAUDE_CODE_URLS=legacy G mcp clients > "$R/legacy.log" 2>&1; rc=$?
t 'GOJO_MCP_CLAUDE_CODE_URLS=legacy writes /<name> for Claude Code only' "$R/legacy.log" \
  eval "[[ $rc == 0 ]] && [[ \$(url_of '$K' alpha) == '$BASE/alpha' && \$(url_of '$C' beta) == '$BASE/profile/cs/mcp/beta' ]] && ! grep -q 'conflicting' '$R/legacy.log'"
GOJO_MCP_CLAUDE_CODE_URLS=mcp G mcp clients > "$R/style-mcp.log" 2>&1; rc=$?
t 'GOJO_MCP_CLAUDE_CODE_URLS=mcp writes /mcp/<name> for Claude Code only, moving the /<name> entry' "$R/style-mcp.log" \
  eval "[[ $rc == 0 ]] && [[ \$(url_of '$K' alpha) == '$BASE/mcp/alpha' && \$(url_of '$C' beta) == '$BASE/profile/cs/mcp/beta' ]] && ! grep -q 'conflicting' '$R/style-mcp.log'"
GOJO_MCP_CLAUDE_CODE_URLS=PROFILE G mcp clients > "$R/style-upper.log" 2>&1; rc=$?
t 'the style value is case-insensitive (PROFILE)' "$R/style-upper.log" \
  eval "[[ $rc == 0 ]] && [[ \$(url_of '$K' alpha) == '$BASE/profile/cs/mcp/alpha' ]] && ! grep -q 'conflicting' '$R/style-upper.log'"
GOJO_MCP_CLAUDE_CODE_URLS=mcp G mcp clients > /dev/null 2>&1
SUMS=$(for f in "$K" "$C" "$D" "$X"; do SUM "$f"; done)
GOJO_MCP_CLAUDE_CODE_URLS=auto G mcp clients > "$R/badstyle.log" 2>&1; rc=$?
t 'an unknown GOJO_MCP_CLAUDE_CODE_URLS value fails before any write' "$R/badstyle.log" \
  eval "[[ $rc != 0 ]] && grep -q 'GOJO_MCP_CLAUDE_CODE_URLS' '$R/badstyle.log' && [[ \"\$(for f in '$K' '$C' '$D' '$X'; do SUM \"\$f\"; done)\" == \"\$SUMS\" ]]"
G mcp clients > "$R/back.log" 2>&1
t 'the default switches the entry back to /profile/<profile>/mcp/<name>' "$R/back.log" eval "[[ \$(url_of '$K' alpha) == '$BASE/profile/cs/mcp/alpha' ]] && ! grep -q 'conflicting' '$R/back.log'"

# 8b. gojo doctor names Claude Code entries still on the deprecated address
cp "$K" "$R/k.keep"; cp "$W/domain.json" "$R/domain.keep"
python3 -I - "$W/domain.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); d["mcp"]["enabled"] = True
open(sys.argv[1], "w").write(json.dumps(d) + "\n")
PY
printf '%s\n' "{\"mcpServers\":{\"alpha\":{\"type\":\"http\",\"url\":\"$BASE/alpha\"},\"zeta\":{\"type\":\"http\",\"url\":\"$BASE/zeta\"}}}" > "$K"
G doctor --offline --workspace "$W" > "$R/doctor-style.log" 2>&1
t 'doctor WARNs about a selected route Claude Code still reaches at /<name>, and names the fix' "$R/doctor-style.log" \
  eval "grep -F '.mcp.json: alpha uses the deprecated gateway address' '$R/doctor-style.log' | grep -q WARN && grep -q 'gojo mcp clients' '$R/doctor-style.log'"
t '... but not about an unselected route at /<name>' "$R/doctor-style.log" eval "! grep -F 'deprecated gateway address' '$R/doctor-style.log' | grep -q zeta"
GOJO_MCP_CLAUDE_CODE_URLS=x G doctor --offline --workspace "$W" > "$R/doctor-badstyle.log" 2>&1
t 'doctor FAILs an invalid GOJO_MCP_CLAUDE_CODE_URLS' "$R/doctor-badstyle.log" \
  eval "grep -F \"GOJO_MCP_CLAUDE_CODE_URLS must be profile, mcp or legacy (got 'x')\" '$R/doctor-badstyle.log' | grep -q FAIL"
cp "$R/k.keep" "$K"; cp "$R/domain.keep" "$W/domain.json"

# 9. a tracked .mcp.json is never edited by a toggle
git -C "$W" add -f .mcp.json
cp "$K" "$R/k.before"
G mcp disable beta --client claude-code > "$R/tracked.log" 2>&1
t 'a tracked .mcp.json is left untouched by disable, with the usual warning' "$R/tracked.log" \
  eval "cmp -s '$K' '$R/k.before' && grep -Fq 'tracked .mcp.json left untouched' '$R/tracked.log'"
git -C "$W" rm -q --cached -f .mcp.json

# 10. nothing leaked, nothing started
t 'no credential value in any output or client config' "" no_canary "$R"/*.log "$R/status.json" "$K" "$C" "$D" "$R/state/mcp/manifest.json"
t 'toggles never start a gateway' "" eval '[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]] && ! (exec 3<>"/dev/tcp/127.0.0.1/$GOJO_MCP_PORT") 2>/dev/null'
[[ $HAVE_TOML == 0 ]] && echo '# Codex cases checked only when Python has tomllib (3.11+); skipped here'

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) mcp-client-state checks failed"; exit 1; fi
echo "PASS: $pass mcp-client-state tests"
