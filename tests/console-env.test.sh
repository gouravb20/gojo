#!/bin/bash
# Phase M: setting MCP server variables from the console (console-env-plan.md,
# contract changes C1-C25). End to end with the real bridge
# (`gojo console api env-set|workspace`) and a real gateway started by
# gojo mcp up, under a temp HOME and a temp GOJO_SECRETS_FILE that is NOT
# $HOME/.gojo.json:
#   - one deny-list: src/core/credential-names.mjs and the engine's
#     CONSOLE_ENV_DENY agree on every probe, and both refuse every name, prefix
#     and suffix the plan and C4/C9(e)/C12 list; the value rules (C9(d), C11(a))
#     agree too; the placement rule (C8, C9(a), C12, C13) gives each name its
#     reason;
#   - bridge env-set: unknown / not selected / unsafe slot / denied (even when a
#     catalog declares it) / invalid values / untrusted workspace / a value that
#     would move a trust digest (C9(c), C14) are refused and nothing is written;
#     a set lands in the override store only (0600), with C7 HMAC digests;
#   - through the console of a real gateway: the write checks and restart truth
#     (C1, C9(b)): stored A at launch, a store edited outside the console flips
#     restart_needed and back, every console write reads restart_needed until a
#     restart (setting A again included), right after gojo mcp restart nothing is
#     stale;
#   - one random sentinel in every value; afterwards the only file under the temp
#     tree that contains it is the temp store, nothing in the repo, no argv;
#   - UI: no deprecated-alias text in ui/src or the bundle; the editor's input is
#     a password field that no browser or password manager fills or saves (C9(g),
#     C12), never prefilled; no value in web storage.
# Trust is set up with fixture files only (C3): the trusted workspaces' records
# are written into <temp state>/trust.json from their computed surfaces.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Guard: R is deleted on exit and used as a pgrep pattern, so it must be our own
# fresh temp directory and never the checkout or the directory the suite started in.
# The start directory is recorded once: the suite later does cd "$R", so comparing with
# the live $PWD would refuse the cleanup and leak the temp tree on every run.
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-console-env.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
R_START_PWD=$PWD
r_ok() {
  [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-console-env.?????? \
     && $R != / && $R != "$R_START_PWD" && $R != "$SOURCE" && $SOURCE != "$R"/* && $R_START_PWD != "$R"/* ]]
}
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(realpath "$R") || exit 1
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap 'r_ok && rm -rf "$R"' EXIT
command -v curl >/dev/null || { echo "curl missing; skipping"; exit 0; }

SENT="gojoSENTINEL_$(python3 -I -c 'import secrets; print(secrets.token_hex(8))')"
V_A="${SENT}_A"; V_B="${SENT}_B"; V_SHELL="${SENT}_shell"; V_S="${SENT}_S"; V_G="${SENT}_G"
# Literals in trusted catalog routes (not values: never stored, so not the sentinel)
LIT1="gojoLIT1_$(python3 -I -c 'import secrets; print(secrets.token_hex(8))')"
LIT2="gojoLIT2_$(python3 -I -c 'import secrets; print(secrets.token_hex(8))')"

mkdir -p "$R/home" "$R/bin" "$R/store" "$R/http" "$R/bridge"
for opener in open xdg-open; do
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "%s/opened.log"\nexit 0\n' "$R" > "$R/bin/$opener"; chmod +x "$R/bin/$opener"
done
export PATH="$R/bin:$PATH"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/store/secrets.json"
export CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex" XDG_CONFIG_HOME="$R/home/.config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_MCP_TOKEN_FILE="$R/state/gateway/token"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
# Never the user's real gateway (default port 3100): a port of our own.
PORT=$(python3 -I -c 'import socket
while True:
 s=socket.socket(); s.bind(("127.0.0.1",0)); p=s.getsockname()[1]; s.close()
 if p != 3100: print(p); break')
export GOJO_MCP_PORT=$PORT GOJO_MCP_GATEWAY="http://127.0.0.1:$PORT"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_MCP_SYNC_CLIENTS GOJO_MCP_PACKAGES GOJO_MCP_REQUIRE_TOKEN GOJO_MCP_ALLOW_REMOTE GOJO_MCP_CLAUDE_CODE_URLS GOJO_MCP_CONSOLE GOJO_MCP_BUNDLE_PATH
unset ALPHA_KEY SHARED_TOKEN GAMMA_KEY ENVONLY_TOKEN GOJO_X_REQUIRED
URL=http://127.0.0.1:$PORT
PIDFILE="$R/state/mcp/logs/custom-mcps.pid"
G() { node "$SOURCE/gojo.mjs" "$@"; }
gw_pid() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["pid"])' "$PIDFILE" 2>/dev/null; }
stop_pid() {
  local pid=$1 i
  kill "$pid" 2>/dev/null || return 0
  for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  kill -9 "$pid" 2>/dev/null
  return 0
}
reap_rest() { local pid; r_ok || return 0; for pid in $(pgrep -f -- "$R/" 2>/dev/null); do [[ $pid != "$$" ]] && stop_pid "$pid"; done; return 0; }
cleanup() {
  local gw; gw=$(gw_pid)
  G mcp down > /dev/null 2>&1
  [[ -n $gw ]] && stop_pid "$gw"
  reap_rest
  if [[ -n ${GOJO_TEST_KEEP:-} ]]; then echo "kept $R" >&2; elif r_ok; then rm -rf "$R"; fi
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT

pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; [[ -n ${2:-} && -f $2 ]] && sed -e "s/$SENT/<SENTINEL>/g" "$2" | head -30 >&2; return 0; }
t() { local name=$1 log=${2:-}; shift 2; if "$@"; then ok "$name"; else bad "$name" "$log"; fi; }
js() { node -e 'const fs=require("fs");let j;try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch(e){console.error("not JSON: "+process.argv[1]);process.exit(1)}const ok=(function(){return eval(process.argv[2])})();if(!ok){console.error("assertion failed: "+process.argv[2]);process.exit(1)}' "$1" "$2"; }
no_sent() { ! grep -rqF -- "$SENT" "$@" 2>/dev/null; }
store_has() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); want=json.loads(sys.stdin.read()); sys.exit(0 if all(d.get(k)==v for k,v in want.items() if v is not None) and all(k not in d for k,v in want.items() if v is None) else 1)' "$GOJO_SECRETS_FILE"; }
# store_put NAME VALUE: edit the store as a terminal would (outside the console); mode kept
store_put() { python3 -I -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d[sys.argv[2]]=sys.argv[3]; open(p,"w").write(json.dumps(d))' "$GOJO_SECRETS_FILE" "$1" "$2"; }
mode600() { python3 -I -c 'import os,stat,sys; sys.exit(0 if stat.S_IMODE(os.stat(sys.argv[1]).st_mode)==0o600 else 1)' "$1"; }
# bridge OUT NAME OP BODY: the real bridge with BODY on stdin (never argv, never a file); exit status in $rc
bridge() { local out=$1 name=$2 op=$3 body=$4; G console api "$op" --api 1 --name "$name" > "$R/bridge/$out.json" 2> "$R/bridge/$out.err" < <(printf '%s' "$body"); rc=$?; }
# tree_sig: path + sha256 of every file under the workspace, registry, state and home trees (logs aside)
tree_sig() { python3 -I -c '
import hashlib, os, sys
root = sys.argv[1]
for top in ("ws", "config", "state", "home"):
    for d, dirs, files in sorted(os.walk(os.path.join(root, top))):
        dirs[:] = sorted(x for x in dirs if x != "logs")
        for f in sorted(files):
            p = os.path.join(d, f)
            try: print(os.path.relpath(p, root), hashlib.sha256(open(p, "rb").read()).hexdigest())
            except OSError: print(os.path.relpath(p, root), "unreadable")' "$R"; }
filehash() { python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"; }
cd "$R"

# ── fixture: a home profile whose catalog uses variables, three workspaces ──
# wsone selects alpha and beta. gamma (GAMMA_KEY) and risky (names on the
# deny-list, declared on purpose) are in the catalog but not selected there.
# beta carries the literal LIT1 and lit3 the literal LIT2 (trusted files: a
# value equal to either would move a trust digest, C9(c)/C14). wsthree selects
# risky, lit3 and the p_* routes, which put variables in every kind of slot
# (C9(a), C12). wstwo has no trust record.
HP="$GOJO_CONFIG_HOME/profiles/envprof"; W1="$R/ws/wsone"; W2="$R/ws/wstwo"; W3="$R/ws/wsthree"
mkdir -p "$HP" "$W1" "$W2" "$W3" "$HOME/.cursor"
printf '%s\n' '{"schemaVersion":1,"name":"envprof","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}' > "$HP/gojo.json"
printf '%s\n' '{"plugins":[]}' > "$HP/plugins.json"
python3 -I - "$HP/mcp-catalog.json" "$LIT1" "$LIT2" <<'PY'
import json, sys
out, lit1, lit2 = sys.argv[1:]
u = "http://127.0.0.1:9/"
servers = {
    "alpha": {"url": u + "alpha", "headers": {"Authorization": "Bearer ${ALPHA_KEY}", "X-Env-Only": "${ENVONLY_TOKEN}"},
              "requiredEnv": ["ALPHA_KEY"]},
    "beta": {"url": u + "beta", "headers": {"X-Shared": "${SHARED_TOKEN}", "X-Static": lit1}},
    "gamma": {"url": u + "gamma", "headers": {"X-Gamma": "${GAMMA_KEY}", "X-Shared": "${SHARED_TOKEN}"}, "requiredEnv": ["GAMMA_KEY"]},
    "risky": {"url": u + "risky", "headers": {"X-A": "${GOJO_X_TOKEN}", "X-B": "${LD_PRELOAD}"},
              "requiredEnv": ["NODE_OPTIONS", "HTTPS_PROXY", "GOJO_X_REQUIRED"]},
    "lit3": {"url": u + "lit3", "headers": {"X-Lit": lit2}},
    # placement: C9(a), C12, C17 (routing headers, ${} in a key), C20(a) (every argv reference),
    # C20(b) (location/program words, matched by tokens, in requiredEnv names, env keys, tool_defaults keys)
    "p_authority": {"url": "https://${HOST_X}/mcp"},
    "p_suffix": {"url": "https://api.example.invalid${SUFFIX_X}/mcp"},
    "p_base": {"url": "${BASE_X}/mcp"},
    "p_path": {"url": "https://api.example.invalid/v1/${PATH_X}/mcp?team=${QUERY_X}",
               "headers": {"X-Api-Key": "${HDR_X}", "Host": "${ROUTEHOST_X}", "X-${KEYNAME_X}": "fixed"}},
    "p_argv": {"command": ["node", "server.js", "--token", "${ARGTOK_X}", "--api-key=${ARGKEY_X}", "--require", "${REQ_X}",
                           "${LONE_X}", "--from", "${FROM_X}", "--package", "${PKG_X}", "-e", "${EVAL_X}"]},
    "p_cmd0": {"command": ["${CMD_X}", "serve"]},
    "p_cwd": {"command": ["node", "s.js"], "cwd": "${CWD_X}"},
    "p_env": {"command": ["node", "s.js"],
              "env": {"API_TOKEN": "${ENVVAL_X}", "NODE_OPTIONS": "${ENVBAD_X}", "SERVER_HOST": "${ENVHOST_X}"}},
    "p_tool": {"url": "https://api.example.invalid/tool",
               "tool_defaults": {"search": {"apiKey": "${TOOLDEF_X}", "url": "${TOOLURL_X}"}}},
    "p_req": {"url": "https://api.example.invalid/req", "requiredEnv": ["SVC_URL", "MCP_SHELL_COMMAND", "SQLSERVER_PASSWORD"]},
    "p_mix_a": {"url": "https://api.example.invalid/a", "headers": {"X-Mix": "${MIX_X}"}},
    "p_mix_b": {"url": "https://${MIX_X}/b"},
}
open(out, "w").write(json.dumps({"servers": servers}, indent=1) + "\n")
PY
W3_ROUTES='"risky","lit3","p_authority","p_suffix","p_base","p_path","p_argv","p_cmd0","p_cwd","p_env","p_tool","p_req","p_mix_a","p_mix_b"'
printf '%s\n' '{"schemaVersion":1,"profile":"envprof","teamName":"teamone","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["alpha","beta"]}}' > "$W1/domain.json"
# wstwo: same profile plus a repository test command, and no trust record: the gate fails closed
printf '%s\n' '{"schemaVersion":1,"profile":"envprof","teamName":"teamtwo","repositories":{"root":"repos","items":[{"path":"shop/api","repo":"file:///nowhere/api.git","test":"npm test"}],"submodules":false},"mcp":{"enabled":true,"servers":["alpha"]}}' > "$W2/domain.json"
# wsthree also has a repository test command (a trusted surface entry, security-review #4)
printf '{"schemaVersion":1,"profile":"envprof","teamName":"teamthree","repositories":{"root":"repos","items":[{"path":"shop/web","repo":"file:///nowhere/web.git","test":"npm test"}],"submodules":false},"mcp":{"enabled":true,"servers":[%s]}}\n' "$W3_ROUTES" > "$W3/domain.json"
for w in "$W1" "$W2" "$W3"; do git -C "$w" init -qb main; done
printf '{"workspace":"%s","workspaces":[{"name":"wsone","path":"%s","teamName":"teamone"},{"name":"wstwo","path":"%s","teamName":"teamtwo"},{"name":"wsthree","path":"%s","teamName":"teamthree"}],"trustMigrated":true}\n' \
  "$W1" "$W1" "$W2" "$W3" > "$GOJO_CONFIG_HOME/settings.json"
# the store: stored A for ALPHA_KEY before the gateway starts
printf '{"ALPHA_KEY":"%s"}\n' "$V_A" > "$GOJO_SECRETS_FILE"; chmod 600 "$GOJO_SECRETS_FILE"
# C3: the trust fixture writes only under this suite's own temp state dir, for its own workspaces
[[ $GOJO_STATE_DIR == "$R"/* && $W1 == "$R"/* && $W3 == "$R"/* ]] || { echo "not ok - the trust fixture would write outside $R"; exit 1; }
# trust fixture for wsone and wsthree: the record the trust command would write, computed from each surface
node --input-type=module - "$SOURCE" "$GOJO_STATE_DIR" "$R" "$W1" "$W3" > "$R/trust-fixture.log" 2>&1 <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, stateDir, root, ...workspaces] = process.argv.slice(2);
const imp = (p) => import(pathToFileURL(path.join(src, p)).href);
const { trustContext } = await imp('src/services/trust-gate.mjs');
const { collectTrustSurface, surfaceDigest, describe, INFORMATIONAL_KINDS, TRUST_FILE } = await imp('src/trust.mjs');
const inside = (p) => path.resolve(p).startsWith(fs.realpathSync(root) + path.sep);
const file = path.join(stateDir, TRUST_FILE);
if (!inside(stateDir) || !inside(file)) { console.error(`refusing to write ${file}: not under ${root}`); process.exit(1); }
const records = {};
for (const ws of workspaces) {
  if (!inside(ws)) { console.error(`refusing to trust ${ws}: not under ${root}`); process.exit(1); }
  const surface = collectTrustSurface(trustContext(ws));
  if (!surface.resolvable) { console.error(`${ws}: ${surface.reasons.join('; ')}`); process.exit(1); }
  const entries = surface.entries.filter((e) => !INFORMATIONAL_KINDS.includes(e.kind));
  records[surface.workspace] = { surfaceDigest: surfaceDigest(entries), trustedAt: new Date().toISOString(), trustedBy: 'command',
    cliVersion: 'tests-fixture', summary: describe(surface), entries };
  console.log(`trusted ${surface.workspace} (${entries.length} entries)`);
}
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, workspaces: records }, null, 2)}\n`, { mode: 0o600 });
fs.chmodSync(file, 0o600);
JS
[[ $? == 0 ]] || { echo "not ok - trust fixture"; cat "$R/trust-fixture.log"; exit 1; }

# ── 1. one deny-list, one value rule, one placement rule ───────────────────
node --input-type=module - "$SOURCE" > "$R/deny-js.json" 2> "$R/deny-js.err" <<'JS'
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const src = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(src, p)).href);
const m = await imp('src/core/credential-names.mjs');
const { GATEWAY_ENV_ALLOW } = await imp('src/mcp/control.mjs');
const lists = {};
const walk = (k, v) => {
  if (Array.isArray(v) || v instanceof Set) lists[k] = [...v].filter((x) => typeof x === 'string');
  else if (v && typeof v === 'object') for (const [k2, v2] of Object.entries(v)) walk(`${k}.${k2}`, v2);
};
for (const [k, v] of Object.entries(m)) walk(k, v);
process.stdout.write(JSON.stringify({ allow: [...GATEWAY_ENV_ALLOW], lists, fn: typeof m.isDeniedCredentialName }));
JS
t 'credential-names.mjs exports isDeniedCredentialName' "$R/deny-js.err" js "$R/deny-js.json" 'j.fn==="function"'
# The probe set: the plan's names, C4/C9(e)/C12 additions, both sides' own lists
# (prefixes + "X", "FOO" + suffixes), every GATEWAY_ENV_ALLOW name, case
# variants and names that must stay settable.
python3 -I - "$SOURCE" "$R/deny-js.json" > "$R/probe.json" 2> "$R/probe.err" <<'PY'
import importlib.util, json, sys
src, js_file = sys.argv[1:]
plan_exact = """PATH HOME USER LOGNAME SHELL TMPDIR TEMP TMP LANG TERM TZ PWD IFS ENV BASH_ENV ZDOTDIR PROMPT_COMMAND
EDITOR VISUAL PAGER NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS PYTHONPATH PYTHONHOME PYTHONSTARTUP PYTHONINSPECT
PYTHONUSERBASE PERL5LIB PERL5OPT PERLLIB RUBYOPT RUBYLIB JAVA_TOOL_OPTIONS _JAVA_OPTIONS JDK_JAVA_OPTIONS CLASSPATH
SSL_CERT_FILE SSL_CERT_DIR REQUESTS_CA_BUNDLE CURL_CA_BUNDLE HTTP_PROXY HTTPS_PROXY NO_PROXY ALL_PROXY""".split()
c9e_exact = """KUBECONFIG AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE GCONV_PATH PS4 SHELLOPTS BASHOPTS BROWSER LESSOPEN
LESSCLOSE SSLKEYLOGFILE PS1 PS2 PS3""".split()   # C9(e); PS1-3 from C17.4
proxies = ["http_proxy", "https_proxy", "no_proxy", "all_proxy", "Http_Proxy", "HTTPS_proxy", "No_Proxy", "aLL_pRoXy"]
prefixes = ["LD_", "DYLD_", "GIT_", "SSH_", "GOJO_", "CLAUDE_", "CODEX_", "ANTHROPIC_", "XDG_", "LC_", "npm_config_",
            "NPM_CONFIG_", "UV_", "PIP_", "NODE_", "PYTHON", "DOTNET_", "CORECLR_", "COR_", "CLOUDSDK_"]
suffixes = ["_PROXY", "_OPTS", "_OPTIONS", "_ASKPASS", "_PAGER", "_EDITOR", "_BROWSER", "_PRELOAD"]
must_deny = (plan_exact + c9e_exact + proxies + [p + "X" for p in prefixes] + [p.lower() + "x" for p in prefixes]
             + ["FOO" + s for s in suffixes] + ["foo" + s.lower() for s in suffixes]
             + [n.lower() for n in plan_exact + c9e_exact]   # C4: exact names in any case
             + ["LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_AUTH_SOCK", "GOJO_MCP_TOKEN",
                "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTHROPIC_API_KEY", "XDG_CONFIG_HOME", "LC_ALL", "npm_config_registry",
                "NPM_CONFIG_PREFIX", "UV_INDEX_URL", "PIP_INDEX_URL", "NODE_TLS_REJECT_UNAUTHORIZED", "PYTHONWARNINGS",
                "DOTNET_ROOT", "CORECLR_PROFILER", "COR_PROFILER", "CLOUDSDK_CONFIG", "FTP_PROXY", "MAVEN_OPTS",
                "GRADLE_OPTS", "SUDO_ASKPASS", "GH_PAGER", "SVN_EDITOR", "GH_BROWSER"])
js = json.load(open(js_file))
must_deny += js["allow"]
must_allow = ["ALPHA_KEY", "GITHUB_TOKEN", "GITLAB_TOKEN", "SSHKEY_NAME", "LDAP_PASSWORD", "GOJOX", "XDGISH",
              "LCD_TOKEN", "UVX_TOKEN", "PIPELINE_TOKEN", "NPM_TOKEN", "CLAUDEX", "PATHFINDER_KEY", "HOMEPAGE_TOKEN",
              "SLACK_BOT_TOKEN", "OPENAI_API_KEY", "_PRIVATE_KEY", "A", "CORP_TOKEN", "NODEJS_TOKEN", "DOTNETX_KEY",
              "PROXY_TOKEN", "MY_OPTS_TOKEN", "JIRA_API_TOKEN", "DATADOG_API_KEY", "CONFLUENCE_TOKEN", "TOKEN_OPT"]
extra = [n for lst in js["lists"].values() for n in lst]
spec = importlib.util.spec_from_file_location("engine_mod", f"{src}/mcp/engine.py")
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
deny = getattr(engine, "CONSOLE_ENV_DENY", None)
py_lists = []
def walk(v):
    if isinstance(v, str): py_lists.append(v)
    elif isinstance(v, dict): [walk(x) for x in v.values()]
    elif isinstance(v, (list, tuple, set, frozenset)): [walk(x) for x in v]
walk(deny)
extra += py_lists
extra += [n + "X" for n in extra if n.endswith("_")] + ["FOO" + n for n in extra if n.startswith("_")]
extra += [n.lower() for n in extra] + [n.capitalize() for n in extra]
pred = getattr(engine, "console_env_denied", None)
probe = sorted({n for n in must_deny + must_allow + extra if n and engine.CONSOLE_ENV_NAME_RE.fullmatch(n)})
py = {n: bool(pred(n)) for n in probe} if pred else None
json.dump({"probe": probe, "must_deny": sorted(set(must_deny)), "must_allow": must_allow, "py": py,
           "py_has_list": deny is not None}, sys.stdout)
PY
t 'engine.py has CONSOLE_ENV_DENY and console_env_denied' "$R/probe.err" js "$R/probe.json" 'j.py_has_list && j.py !== null'
node --input-type=module - "$SOURCE" "$R/probe.json" > "$R/deny-cmp.json" 2> "$R/deny-cmp.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, probeFile] = process.argv.slice(2);
const { isDeniedCredentialName } = await import(pathToFileURL(path.join(src, 'src/core/credential-names.mjs')).href);
const p = JSON.parse(fs.readFileSync(probeFile, 'utf8'));
const jsv = Object.fromEntries(p.probe.map((n) => [n, Boolean(isDeniedCredentialName(n))]));
const differ = p.py ? p.probe.filter((n) => jsv[n] !== p.py[n]) : ['(no Python predicate)'];
process.stdout.write(JSON.stringify({
  differ, jsAllowsDenied: p.must_deny.filter((n) => !jsv[n]), jsDeniesAllowed: p.must_allow.filter((n) => jsv[n]),
  pyAllowsDenied: p.py ? p.must_deny.filter((n) => !p.py[n]) : [], pyDeniesAllowed: p.py ? p.must_allow.filter((n) => p.py[n]) : [],
  count: p.probe.length,
}));
JS
t 'JS and Python deny-lists agree on every probe name' "$R/deny-cmp.json" js "$R/deny-cmp.json" 'j.count>300 && j.differ.length===0'
t 'both refuse every listed name, prefix and suffix (plan, C4 any case, C9(e), C12) and every GATEWAY_ENV_ALLOW name' "$R/deny-cmp.json" \
  js "$R/deny-cmp.json" 'j.jsAllowsDenied.length===0 && j.pyAllowsDenied.length===0'
t '... and allow ordinary credential names (GITHUB_TOKEN, CORP_TOKEN, PROXY_TOKEN, ...)' "$R/deny-cmp.json" \
  js "$R/deny-cmp.json" 'j.jsDeniesAllowed.length===0 && j.pyDeniesAllowed.length===0'
# Value rules (C9(d), C11(a)): JS validateCredentialValue and the engine agree, and refuse what they must.
python3 -I - "$SOURCE" "$R/values.json" > "$R/values-py.json" 2> "$R/values-py.err" <<'PY'
import importlib.util, json, sys
src, out = sys.argv[1:]
good = ["abc", "p\u00e4ss w\u00f6rd \u20ac", "a$b", "x{y}", "$", "{", "}", "$ {", "\u200b", "\ufeff", "\U0001F511key",
        "v" * 8192, "\U0001F511" * 8192, "-dash-first", "q\"uote'and\\backslash"]
bad = ["", " ", "   ", "\u00a0", "\u3000 ", "a\nb", "a\rb", "a\x00b", "a\tb", "\t", "a\x01b", "a\x1bb", "a\x1fb",
       "a\x7fb", "a\x80b", "a\x85b", "a\x9fb", "a\u2028b", "a\u2029b", "a\ud800b", "a\udfffb", "\ud83d", "\udd11",
       "${X}", "a${b}", "${", "pre${", "v" * 8193, "\U0001F511" * 8193]
json.dump({"good": good, "bad": bad}, open(out, "w"))
spec = importlib.util.spec_from_file_location("engine_mod", f"{src}/mcp/engine.py")
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)
doc = json.load(open(out))
json.dump({"good": [engine._env_value_problem(v) == "" for v in doc["good"]],
           "bad": [engine._env_value_problem(v) == "" for v in doc["bad"]]}, sys.stdout)
PY
node --input-type=module - "$SOURCE" "$R/values.json" "$R/values-py.json" > "$R/values-cmp.json" 2> "$R/values-cmp.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, valuesFile, pyFile] = process.argv.slice(2);
const { validateCredentialValue } = await import(pathToFileURL(path.join(src, 'src/core/credential-names.mjs')).href);
const v = JSON.parse(fs.readFileSync(valuesFile, 'utf8'));
const py = JSON.parse(fs.readFileSync(pyFile, 'utf8'));
const okJs = (x) => validateCredentialValue(x) === null;
const show = (x) => JSON.stringify(x.length > 20 ? `${x.slice(0, 8)}...(${x.length} units)` : x);
process.stdout.write(JSON.stringify({
  jsRefusesGood: v.good.filter((x) => !okJs(x)).map(show), jsAcceptsBad: v.bad.filter(okJs).map(show),
  pyRefusesGood: v.good.filter((x, i) => !py.good[i]).map(show), pyAcceptsBad: v.bad.filter((x, i) => py.bad[i]).map(show),
  differ: [...v.good.map((x, i) => okJs(x) !== py.good[i] ? show(x) : null), ...v.bad.map((x, i) => okJs(x) !== py.bad[i] ? show(x) : null)].filter(Boolean),
}));
JS
t 'value rules: JS and Python agree on every probe value' "$R/values-cmp.json" js "$R/values-cmp.json" 'j.differ.length===0'
t 'value rules: both refuse empty, whitespace, C0 (tab too), DEL, C1, U+2028/9, lone surrogates, ${, 8193 code points' "$R/values-cmp.json" \
  js "$R/values-cmp.json" 'j.jsAcceptsBad.length===0 && j.pyAcceptsBad.length===0'
t 'value rules: both accept spaces, non-ASCII, a lone $ or {, emoji, 8192 code points' "$R/values-cmp.json" \
  js "$R/values-cmp.json" 'j.jsRefusesGood.length===0 && j.pyRefusesGood.length===0'
# C19: the one HMAC test vector (key = the nonce's 32 bytes, message = the value's UTF-8 bytes, lowercase hex)
VEC_NONCE=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
VEC_WANT=44010d94d2aad789f85bb10101e99d7d6623fec5bbada349e6737c12ccbc187b
node --input-type=module - "$SOURCE" "$VEC_NONCE" > "$R/vector-js.txt" 2> "$R/vector-js.err" <<'JS'
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, nonce] = process.argv.slice(2);
const { envDigests } = await import(pathToFileURL(path.join(src, 'src/console/state.mjs')).href);
const d = envDigests([{ name: 'v', env: [{ name: 'VEC_KEY', stored: true }] }], { VEC_KEY: 'v\u00e5lue-\u20ac-x' }, nonce);
process.stdout.write(String(d.VEC_KEY));
JS
VEC_PY=$(python3 -I -c 'import hashlib,hmac,sys; print(hmac.new(bytes.fromhex(sys.argv[1]), "v\u00e5lue-\u20ac-x".encode(), hashlib.sha256).hexdigest())' "$VEC_NONCE")
t "C19 test vector: the bridge's envDigests and Python's HMAC both give 44010d94..." "$R/vector-js.err" \
  eval "[[ \$(cat '$R/vector-js.txt') == $VEC_WANT && $VEC_PY == $VEC_WANT ]]"
# Placement (C8, C9(a), C12, C13, C17, C20): the reason credentialNameStatus gives each name of the fixture catalog.
cat > "$R/placement-want.json" <<'JSON'
{"wsthree": {"HOST_X": "unsafe_slot", "SUFFIX_X": "unsafe_slot", "BASE_X": "unsafe_slot", "PATH_X": null, "QUERY_X": null,
             "HDR_X": null, "ROUTEHOST_X": "unsafe_slot", "KEYNAME_X": "unsafe_slot",
             "ARGTOK_X": "unsafe_slot", "ARGKEY_X": "unsafe_slot", "REQ_X": "unsafe_slot", "LONE_X": "unsafe_slot",
             "FROM_X": "unsafe_slot", "PKG_X": "unsafe_slot", "EVAL_X": "unsafe_slot", "CMD_X": "unsafe_slot",
             "CWD_X": "unsafe_slot", "ENVVAL_X": null, "ENVBAD_X": "unsafe_slot", "ENVHOST_X": "unsafe_slot",
             "TOOLDEF_X": null, "TOOLURL_X": "unsafe_slot", "SVC_URL": "unsafe_slot", "MCP_SHELL_COMMAND": "unsafe_slot",
             "SQLSERVER_PASSWORD": null, "MIX_X": "unsafe_slot"},
 "wsone": {"ALPHA_KEY": null, "ENVONLY_TOKEN": null, "SHARED_TOKEN": null, "GAMMA_KEY": "not_selected",
           "PATH_X": "not_selected", "HOST_X": "unsafe_slot"},
 "denied": ["GOJO_X_TOKEN", "LD_PRELOAD", "NODE_OPTIONS", "HTTPS_PROXY", "GOJO_X_REQUIRED"]}
JSON
node --input-type=module - "$SOURCE" "$HP/mcp-catalog.json" "$R/placement-want.json" "$W3_ROUTES" > "$R/placement.json" 2> "$R/placement.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, catFile, wantFile, w3] = process.argv.slice(2);
const m = await import(pathToFileURL(path.join(src, 'src/core/credential-names.mjs')).href);
// credentialNameStatus: every name with its reason; settableCredentialNames: the gate (settable entries only)
const status = m.credentialNameStatus || m.settableCredentialNames;
const cat = JSON.parse(fs.readFileSync(catFile, 'utf8')).servers;
const want = JSON.parse(fs.readFileSync(wantFile, 'utf8'));
const selected = { wsthree: JSON.parse(`[${w3}]`), wsone: ['alpha', 'beta'] };
const wrong = [];
const denied = [];
const gate = [];
for (const ws of ['wsthree', 'wsone']) {
  const got = status(cat, { selected: selected[ws] });
  for (const [name, reason] of Object.entries(want[ws])) {
    const e = got.get(name);
    if (!e || e.reason !== reason || e.settable !== (reason === null)) wrong.push(`${ws} ${name}: want ${reason}, got ${e ? `${e.settable}/${e.reason}` : 'no entry'}`);
  }
  denied.push(...want.denied.filter((n) => got.has(n)).map((n) => `${ws} ${n}`));
  const open = m.settableCredentialNames(cat, { selected: selected[ws] });
  for (const [name, reason] of Object.entries(want[ws])) if (open.has(name) !== (reason === null)) gate.push(`${ws} ${name}`);
}
process.stdout.write(JSON.stringify({ wrong, denied, gate }));
JS
t 'placement (cli): header, URL path/query, env and tool_defaults values are settable; URL authority, every argv reference (C20(a)), command[0], cwd, routing headers, ${} in a key, a denied env key, location/program words (C20(b), by tokens) and ANY unsafe reference are unsafe_slot' \
  "$R/placement.json" js "$R/placement.json" 'j.wrong.filter(s=>s.startsWith("wsthree")).length===0'
t 'placement (cli): a name only unselected routes use is not_selected, unsafe_slot wins over not_selected (C17); selected value-slot names are settable' \
  "$R/placement.json" js "$R/placement.json" 'j.wrong.filter(s=>s.startsWith("wsone")).length===0'
t 'placement (cli): a denied name is never an entry, even when a catalog declares it (C13)' "$R/placement.json" js "$R/placement.json" 'j.denied.length===0'
t 'placement (cli): settableCredentialNames lets through exactly the settable names' "$R/placement.json" js "$R/placement.json" 'j.gate.length===0'
# Location/program words (C20(b), C24, C25): one route per case on a scratch catalog (not the
# trusted fixture), every route selected; a bundle case gets its manifest from bundleManifest.
node --input-type=module - "$SOURCE" > "$R/placement-words.json" 2> "$R/placement-words.err" <<'JS'
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src] = process.argv.slice(2);
const m = await import(pathToFileURL(path.join(src, 'src/core/credential-names.mjs')).href);
const U = 'https://api.example.invalid/mcp';
const req = (n) => ({ url: U, requiredEnv: [n] });
const envKey = (k, n) => ({ command: ['node', 's.js'], env: { [k]: `\${${n}}` } });
const tool = (k, n) => ({ url: U, tool_defaults: { q: { [k]: `\${${n}}` } } });
const pin = (i) => i.toString(16).padStart(64, '0');
const manifests = {};
const bundle = (i, envName, n) => {
  manifests[pin(i)] = { server: { type: 'node', mcp_config: { command: 'node', args: ['${__dirname}/s.js'], env: { [envName]: '${user_config.k}' } } },
    user_config: { k: { type: 'string', title: 'k', description: 'k' } } };
  return { mcpb: `b${i}.mcpb`, sha256: pin(i), user_config: { k: `\${${n}}` } };
};
const U_ = 'unsafe_slot';
const groups = {
  c20b: [[req('JIRA_URL'), 'JIRA_URL', U_], [envKey('GITHUB_API_URL', 'GH_API_X'), 'GH_API_X', U_],
    [envKey('MCP_SHELL_COMMAND', 'SHELLCMD_X'), 'SHELLCMD_X', U_], [tool('url', 'TDURL_X'), 'TDURL_X', U_],
    [req('SQLSERVER_PROD_SQL_USER'), 'SQLSERVER_PROD_SQL_USER', null], [req('PORTAL_TOKEN'), 'PORTAL_TOKEN', null],
    [req('SQLSERVER_X_SQL_PASSWORD'), 'SQLSERVER_X_SQL_PASSWORD', null], [req('API_TOKEN'), 'API_TOKEN', null],
    [{ url: U, headers: { Authorization: 'Bearer ${AUTHZ_X}' } }, 'AUTHZ_X', null]],
  c24: [[req('OPENAI_API_BASE'), 'OPENAI_API_BASE', U_], [req('X_API_ORIGIN'), 'X_API_ORIGIN', U_],
    [req('SOMETOOL_HOME'), 'SOMETOOL_HOME', U_], [req('DATA_ROOT'), 'DATA_ROOT', U_], [req('apiBase'), 'apiBase', U_],
    [envKey('LITELLM_API_BASE', 'LL_BASE'), 'LL_BASE', U_], [tool('apiBase', 'TD_BASE'), 'TD_BASE', U_],
    [bundle(1, 'OPENAI_API_BASE', 'UC_BASE'), 'UC_BASE', U_], [bundle(2, 'OPENAI_API_KEY', 'UC_KEY'), 'UC_KEY', null],
    [req('KNOWLEDGE_BASE_ID'), 'KNOWLEDGE_BASE_ID', null], [req('VAULT_ROOT_TOKEN'), 'VAULT_ROOT_TOKEN', null],
    [req('HOME_ASSISTANT_TOKEN'), 'HOME_ASSISTANT_TOKEN', null], [req('ORIGIN_KEY'), 'ORIGIN_KEY', null],
    [req('DATABASE_PASSWORD'), 'DATABASE_PASSWORD', null], [tool('baseId', 'TD_BASEID'), 'TD_BASEID', null]],
  gac: [[envKey('GOOGLE_APPLICATION_CREDENTIALS', 'GAC_X'), 'GAC_X', U_],
    [envKey('google_application_credentials', 'GAC_LC'), 'GAC_LC', U_],
    [bundle(3, 'GOOGLE_APPLICATION_CREDENTIALS', 'UC_GAC'), 'UC_GAC', U_],
    [req('GOOGLE_APPLICATION_CREDENTIALS'), 'GOOGLE_APPLICATION_CREDENTIALS', U_],
    [envKey('GOOGLE_CREDENTIALS_JSON', 'GC_JSON'), 'GC_JSON', null]],
  c25: [[req('ZENDESK_SUBDOMAIN'), 'ZENDESK_SUBDOMAIN', U_], [req('SUBDOMAIN_NAME'), 'SUBDOMAIN_NAME', U_],
    [req('SUBDOMAIN_PREFIX'), 'SUBDOMAIN_PREFIX', U_],
    [req('ATLASSIAN_SITE'), 'ATLASSIAN_SITE', U_], [req('SERVICENOW_INSTANCE'), 'SERVICENOW_INSTANCE', U_],
    [req('SNOWFLAKE_ACCOUNT'), 'SNOWFLAKE_ACCOUNT', U_], [req('GCP_SERVICE_ACCOUNT'), 'GCP_SERVICE_ACCOUNT', U_],
    [req('snowflakeAccount'), 'snowflakeAccount', U_], [envKey('ATLASSIAN_SITE', 'E_SITE'), 'E_SITE', U_],
    [tool('instance', 'TD_INSTANCE'), 'TD_INSTANCE', U_], [tool('subdomain', 'TD_SUB'), 'TD_SUB', U_],
    [bundle(4, 'ZENDESK_SUBDOMAIN', 'UC_SUB'), 'UC_SUB', U_], [bundle(5, 'SNOWFLAKE_ACCOUNT', 'UC_ACCT'), 'UC_ACCT', U_],
    [req('SITE_TOKEN'), 'SITE_TOKEN', null], [req('INSTANCE_KEY'), 'INSTANCE_KEY', null], [req('ACCOUNT_ID'), 'ACCOUNT_ID', null],
    [req('SERVICE_ACCOUNT_KEY'), 'SERVICE_ACCOUNT_KEY', null], [req('SNOWFLAKE_ACCOUNT_PASSWORD'), 'SNOWFLAKE_ACCOUNT_PASSWORD', null],
    [envKey('SITE_TOKEN', 'E_SITE_TOKEN'), 'E_SITE_TOKEN', null], [tool('instanceId', 'TD_INSTANCE_ID'), 'TD_INSTANCE_ID', null],
    [bundle(6, 'SNOWFLAKE_ACCOUNT_KEY', 'UC_ACCT_KEY'), 'UC_ACCT_KEY', null]],
  // a plural (-s, -es, -ies) counts as its singular word
  plural: [[req('ALLOWED_ADDRESSES'), 'ALLOWED_ADDRESSES', U_], [req('MCP_REGISTRIES'), 'MCP_REGISTRIES', U_],
    [req('EXTRA_INDEXES'), 'EXTRA_INDEXES', U_], [req('SNOWFLAKE_ACCOUNTS'), 'SNOWFLAKE_ACCOUNTS', U_],
    [envKey('RELAY_ADDRESSES', 'RELAY_X'), 'RELAY_X', U_], [tool('accounts', 'TD_ACCOUNTS'), 'TD_ACCOUNTS', U_],
    [req('ACCESS_TOKEN'), 'ACCESS_TOKEN', null], [req('API_KEYS'), 'API_KEYS', null], [req('SECRETS'), 'SECRETS', null],
    [req('CLASSES'), 'CLASSES', null], [req('STATUSES'), 'STATUSES', null]],
};
const out = {};
for (const [g, cases] of Object.entries(groups)) {
  const cat = Object.fromEntries(cases.map(([def], i) => [`${g}_${i}`, def]));
  const opts = { selected: Object.keys(cat), bundleManifest: (_route, def) => manifests[def.sha256] ?? null };
  const got = m.credentialNameStatus(cat, opts);
  const open = m.settableCredentialNames(cat, opts);
  out[g] = cases.filter(([, n, want]) => { const e = got.get(n); return !e || e.reason !== want || e.settable !== (want === null) || open.has(n) !== (want === null); })
    .map(([, n, want]) => { const e = got.get(n); return `${n}: want ${want}, got ${e ? `${e.settable}/${e.reason}` : 'no entry'}`; });
}
process.stdout.write(JSON.stringify(out));
JS
t 'placement words (C20(b)): JIRA_URL, an env key GITHUB_API_URL or MCP_SHELL_COMMAND, a tool_defaults key url are unsafe_slot; SQLSERVER_PROD_SQL_USER, PORTAL_TOKEN, SQLSERVER_X_SQL_PASSWORD, API_TOKEN, an Authorization value stay settable' \
  "$R/placement-words.json" js "$R/placement-words.json" 'j.c20b.length===0'
t 'placement words (C24): BASE/ORIGIN/HOME/ROOT as the LAST word (OPENAI_API_BASE, apiBase, DATA_ROOT, a bundle env key) are unsafe_slot; KNOWLEDGE_BASE_ID, VAULT_ROOT_TOKEN, HOME_ASSISTANT_TOKEN, ORIGIN_KEY, baseId stay settable' \
  "$R/placement-words.json" js "$R/placement-words.json" 'j.c24.length===0'
t 'placement words (C24): GOOGLE_APPLICATION_CREDENTIALS (any case, catalog or bundle env key, or requiredEnv) holds a file path: unsafe_slot; GOOGLE_CREDENTIALS_JSON stays settable' \
  "$R/placement-words.json" js "$R/placement-words.json" 'j.gac.length===0'
t 'placement words (C25): SUBDOMAIN anywhere, SITE/INSTANCE/ACCOUNT as the last word (requiredEnv, env and bundle env keys, tool_defaults keys) are unsafe_slot; SITE_TOKEN, INSTANCE_KEY, ACCOUNT_ID, SERVICE_ACCOUNT_KEY, SNOWFLAKE_ACCOUNT_PASSWORD, instanceId stay settable' \
  "$R/placement-words.json" js "$R/placement-words.json" 'j.c25.length===0'
t 'placement words: a plural counts as its singular (ALLOWED_ADDRESSES, MCP_REGISTRIES, EXTRA_INDEXES, SNOWFLAKE_ACCOUNTS, accounts are unsafe_slot; API_KEYS, SECRETS, CLASSES, STATUSES stay settable)' \
  "$R/placement-words.json" js "$R/placement-words.json" 'j.plural.length===0'

# C21: a pinned bundle the gateway never unpacked is read from its .mcpb archive (engine
# --inspect-bundle, checked against the pin); a wrong pin or a missing file is bundle_unknown.
# Its own registry, state and home under $R/c21, so the trusted fixture above is not touched.
C21="$R/c21"; BP="$C21/config/profiles/bprof"; WB="$C21/ws/wsb"
mkdir -p "$BP" "$WB" "$C21/home" "$C21/state" "$C21/store"
c21env() { HOME="$C21/home" GOJO_CONFIG_HOME="$C21/config" GOJO_STATE_DIR="$C21/state" GOJO_SECRETS_FILE="$C21/store/secrets.json" \
  CLAUDE_CONFIG_DIR="$C21/home/.claude" CODEX_HOME="$C21/home/.codex" XDG_CONFIG_HOME="$C21/home/.config" "$@"; }
printf '{}\n' > "$C21/store/secrets.json"; chmod 600 "$C21/store/secrets.json"
python3 -I "$SOURCE/tests/fixtures/make_bundle.py" "$BP/echo.mcpb" > /dev/null
python3 -I "$SOURCE/tests/fixtures/make_bundle.py" "$BP/gone.mcpb" --version 2.0.0 > /dev/null
PIN_ECHO=$(filehash "$BP/echo.mcpb"); PIN_GONE=$(filehash "$BP/gone.mcpb"); rm -f "$BP/gone.mcpb"
printf '%s\n' '{"schemaVersion":1,"name":"bprof","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}' > "$BP/gojo.json"
printf '%s\n' '{"plugins":[]}' > "$BP/plugins.json"
# echo.mcpb's manifest: api_token -> env ECHO_TOKEN and greeting -> env ECHO_GREETING (value slots), root is a directory
python3 -I - "$BP/mcp-catalog.json" "$PIN_ECHO" "$PIN_GONE" <<'PY'
import json, sys
out, pin, pin_gone = sys.argv[1:]
servers = {
    "bun": {"mcpb": "echo.mcpb", "sha256": pin, "user_config": {"api_token": "${EBN_TOKEN}", "greeting": "${EBN_GREET}", "root": "${EBN_ROOT}"}},
    "bunbad": {"mcpb": "echo.mcpb", "sha256": "f" * 64, "user_config": {"api_token": "${EBNBAD_TOKEN}"}},
    "bungone": {"mcpb": "gone.mcpb", "sha256": pin_gone, "user_config": {"api_token": "${EBNGONE_TOKEN}"}},
}
open(out, "w").write(json.dumps({"servers": servers}, indent=1) + "\n")
PY
printf '%s\n' '{"schemaVersion":1,"profile":"bprof","teamName":"teamb","repositories":{"submodules":false},"mcp":{"enabled":true,"servers":["bun","bunbad","bungone"]}}' > "$WB/domain.json"
git -C "$WB" init -qb main
printf '{"workspace":"%s","workspaces":[{"name":"wsb","path":"%s","teamName":"teamb"}],"trustMigrated":true}\n' "$WB" "$WB" > "$C21/config/settings.json"
c21env node --input-type=module - "$SOURCE" "$BP/mcp-catalog.json" "$WB" > "$R/c21-reader.json" 2> "$R/c21-reader.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, catFile, ws] = process.argv.slice(2);
const m = await import(pathToFileURL(path.join(src, 'src/core/credential-names.mjs')).href);
const c = await import(pathToFileURL(path.join(src, 'src/mcp/control.mjs')).href);
const cat = JSON.parse(fs.readFileSync(catFile, 'utf8')).servers;
const selected = Object.keys(cat);
const pick = (st) => Object.fromEntries(['EBN_TOKEN', 'EBN_GREET', 'EBN_ROOT', 'EBNBAD_TOKEN', 'EBNGONE_TOKEN']
  .map((n) => [n, st.has(n) ? st.get(n).reason : 'no entry']));
process.stdout.write(JSON.stringify({
  reader: pick(m.credentialNameStatus(cat, { selected, bundleManifest: c.bundleManifestReader(ws) })),
  none: pick(m.credentialNameStatus(cat, { selected })) }));
JS
t 'C21: an unpacked-nowhere bundle is read from its pinned .mcpb: its value-slot user_config names are settable, a directory key is unsafe_slot' "$R/c21-reader.err" \
  js "$R/c21-reader.json" 'j.reader.EBN_TOKEN===null && j.reader.EBN_GREET===null && j.reader.EBN_ROOT==="unsafe_slot"'
t 'C21: a pin the archive does not match, or a bundle file that is not on this machine, stays bundle_unknown' "$R/c21-reader.err" \
  js "$R/c21-reader.json" 'j.reader.EBNBAD_TOKEN==="bundle_unknown" && j.reader.EBNGONE_TOKEN==="bundle_unknown"'
t 'C21: without a manifest reader every bundle name fails closed (bundle_unknown)' "$R/c21-reader.err" \
  js "$R/c21-reader.json" 'j.none.EBN_TOKEN==="bundle_unknown" && j.none.EBN_GREET==="bundle_unknown"'
c21env G console api workspace --api 1 --name wsb > "$R/bridge-c21.json" 2> "$R/bridge-c21.err" < <(printf '{}'); rc=$?
t 'C21 through the bridge: the workspace rows say settable for the archived bundle and bundle_unknown for the bad pin and the missing file' "$R/bridge-c21.err" \
  eval "[[ $rc == 0 ]] && js '$R/bridge-c21.json' 'const r=Object.fromEntries(j.mcp.servers.flatMap(s=>(s.env||[]).map(x=>[x.name,x]))); r.EBN_TOKEN.settable===true && r.EBN_TOKEN.reason===null && r.EBN_ROOT.reason===\"unsafe_slot\" && r.EBNBAD_TOKEN.reason===\"bundle_unknown\" && r.EBNGONE_TOKEN.reason===\"bundle_unknown\"'"
t '... and reading the archive unpacked nothing (no manifest.json anywhere in its tree)' "" eval "[[ -z \$(find '$C21' -name manifest.json 2>/dev/null) ]]"
# The reader keeps a miss for its own lifetime (per route and pin): a python3 first on PATH that
# logs every --inspect-bundle and fails. The log path is written into the fake (the spawn's
# environment is scrubbed).
REALPY=$(command -v python3); mkdir -p "$C21/fakepy"
printf '#!/bin/sh\ncase "$*" in *--inspect-bundle*) echo x >> "%s"; exit 1;; esac\nexec "%s" "$@"\n' "$C21/spawns.log" "$REALPY" > "$C21/fakepy/python3"
chmod +x "$C21/fakepy/python3"
PATH="$C21/fakepy:$PATH" c21env node --input-type=module - "$SOURCE" "$BP/mcp-catalog.json" "$WB" "$C21/spawns.log" > "$R/c21-memo.json" 2> "$R/c21-memo.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [src, catFile, ws, log] = process.argv.slice(2);
const c = await import(pathToFileURL(path.join(src, 'src/mcp/control.mjs')).href);
const def = JSON.parse(fs.readFileSync(catFile, 'utf8')).servers.bunbad;
const lines = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
const read = c.bundleManifestReader(ws);
const a = read('bunbad', def); const b = read('bunbad', def); const once = lines();
const fresh = c.bundleManifestReader(ws)('bunbad', def); const twice = lines();
process.stdout.write(JSON.stringify({ nulls: [a, b, fresh].every((x) => x === null), once, twice }));
JS
t 'C21 reader: a failed archive read is kept for the reader (two lookups, one spawn); a new reader tries again' "$R/c21-memo.err" \
  js "$R/c21-memo.json" 'j.nulls && j.once===1 && j.twice===2'

# ── 2. the bridge op itself ─────────────────────────────────────────────────
NONCE=$(python3 -I -c 'import secrets; print(secrets.token_hex(32))')
bridge warm wsone workspace "$(printf '{}')"   # first run: anything gojo sets up once is not a write by env-set
bridge warm3 wsthree workspace "$(printf '{}')"
SIG0=$(tree_sig)
STORE0=$(filehash "$GOJO_SECRETS_FILE")
TRUST0=$(filehash "$GOJO_STATE_DIR/trust.json")
store_same() { [[ $(filehash "$GOJO_SECRETS_FILE") == "$STORE0" ]]; }
trust_same() { [[ $(filehash "$GOJO_STATE_DIR/trust.json") == "$TRUST0" ]]; }
bridge unknown wsone env-set "$(printf '{"set":{"NOT_DECLARED_KEY":"%s"},"clear":[]}' "$V_G")"
t 'env-set: a name no route uses -> exit 2 unknown_variable, store unchanged' "$R/bridge/unknown.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/unknown.json' 'j.error.code===\"unknown_variable\"' && store_same"
for name in NODE_OPTIONS GOJO_X_TOKEN LD_PRELOAD HTTPS_PROXY PATH GOJO_X_REQUIRED KUBECONFIG MAVEN_OPTS cloudsdk_config Path; do
  bridge "deny-$name" wsone env-set "$(printf '{"set":{"%s":"%s"},"clear":[]}' "$name" "$V_G")"
  t "env-set: $name -> denied_variable (checked before unknown, even when the catalog declares it)" "$R/bridge/deny-$name.err" \
    eval "[[ $rc == 2 ]] && js '$R/bridge/deny-$name.json' 'j.error.code===\"denied_variable\"' && store_same"
done
bridge deny-clear wsone env-set "$(printf '{"clear":["PATH"]}')"
t 'env-set: clearing a denied name is denied too' "$R/bridge/deny-clear.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/deny-clear.json' 'j.error.code===\"denied_variable\"' && store_same"
python3 -I - "$V_G" > "$R/bridge/invalid-bodies.jsonl" <<'PY'
import json, sys
v = sys.argv[1]
for value in ["", "   ", v + "\nX", v + "\rX", v + "\x00X", v + "z" * (8193 - len(v)), v + "\tX", v + "\x01X", v + "\x7fX",
              v + "\x85X", v + "\u2028X", v + "\ud800X", v + "${ALPHA_KEY}", v + "\x1b[31mX"]:
    print(json.dumps({"set": {"ALPHA_KEY": value}, "clear": []}))
PY
i=0
while IFS= read -r body; do
  i=$((i+1)); bridge "invalid-$i" wsone env-set "$(printf '%s' "$body")"
  t "env-set: invalid value #$i (empty, blank, LF, CR, NUL, 8193 chars, tab, U+0001, DEL, NEL, U+2028, lone surrogate, \${, ESC) -> invalid_value" "$R/bridge/invalid-$i.err" \
    eval "[[ $rc == 2 ]] && js '$R/bridge/invalid-$i.json' 'j.error.code===\"invalid_value\"' && store_same"
done < "$R/bridge/invalid-bodies.jsonl"
rm -f "$R/bridge/invalid-bodies.jsonl"   # the test's own request file: not a product surface
bridge dupclear wsone env-set "$(printf '{"clear":["SHARED_TOKEN","SHARED_TOKEN"]}')"
t 'env-set: a name twice in clear -> bad_request (C5)' "$R/bridge/dupclear.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/dupclear.json' 'j.error.code===\"bad_request\"' && store_same"
bridge notsel wsone env-set "$(printf '{"set":{"GAMMA_KEY":"%s"},"clear":[]}' "$V_G")"
t 'env-set: a name only an unselected route uses -> unknown_variable naming gojo add-mcp gamma (C8, C13)' "$R/bridge/notsel.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/notsel.json' 'j.error.code===\"unknown_variable\" && j.error.message.includes(\"gojo add-mcp gamma\")' && store_same"
for name in HOST_X REQ_X CMD_X MIX_X; do
  bridge "unsafe-$name" wsthree env-set "$(printf '{"set":{"%s":"%s"},"clear":[]}' "$name" "$V_G")"
  t "env-set: $name (unsafe slot) -> unknown_variable with the terminal command (C9(a), C13)" "$R/bridge/unsafe-$name.err" \
    eval "[[ $rc == 2 ]] && js '$R/bridge/unsafe-$name.json' 'j.error.code===\"unknown_variable\" && j.error.message.includes(\"$name\") && j.error.message.includes(\"gojo add-mcp\")' && store_same"
done
bridge untrusted wstwo env-set "$(printf '{"set":{"ALPHA_KEY":"%s"},"clear":[]}' "$V_G")"
t 'env-set on an untrusted workspace -> untrusted_workspace pointing at the terminal, store unchanged, no trust recorded' "$R/bridge/untrusted.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/untrusted.json' 'j.error.code===\"untrusted_workspace\" && /terminal/i.test(j.error.message)' && store_same && ! grep -q 'wstwo' '$GOJO_STATE_DIR/trust.json'"
bridge surface1 wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[]}' "$LIT1")"
t 'env-set: a value that appears in this workspace trusted files -> trust_surface_change naming the variable, store unchanged (C9(c))' "$R/bridge/surface1.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/surface1.json' 'j.error.code===\"trust_surface_change\" && j.error.message.includes(\"SHARED_TOKEN\") && j.error.message.includes(\"gojo add-mcp\")' && store_same"
bridge surface3 wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[]}' "$LIT2")"
t 'env-set: a value that appears in ANOTHER trusted workspace files -> trust_surface_change naming that workspace (C14)' "$R/bridge/surface3.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/surface3.json' 'j.error.code===\"trust_surface_change\" && j.error.message.includes(\"wsthree\")' && store_same"
LIT_PART=${LIT1:9:12}
bridge surfacesub wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[]}' "$LIT_PART")"
t 'env-set: a value found INSIDE a trusted literal -> trust_surface_change too (redaction matches substrings, C22)' "$R/bridge/surfacesub.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/surfacesub.json' 'j.error.code===\"trust_surface_change\"' && store_same"
bridge surfacenpm wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[]}' 'npm test')"
t "env-set: a value equal to another trusted workspace's repository test command -> trust_surface_change naming it (C14)" "$R/bridge/surfacenpm.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/surfacenpm.json' 'j.error.code===\"trust_surface_change\" && j.error.message.includes(\"wsthree\") && j.error.message.includes(\"SHARED_TOKEN\")' && store_same"
bridge surfacetest wsthree env-set "$(printf '{"set":{"PATH_X":"%s"},"clear":[]}' 'test')"
t 'env-set: "test" inside the trusted test command "npm test" -> trust_surface_change (security-review #4, C22)' "$R/bridge/surfacetest.err" \
  eval "[[ $rc == 2 ]] && js '$R/bridge/surfacetest.json' 'j.error.code===\"trust_surface_change\" && j.error.message.includes(\"PATH_X\")' && store_same"
t '... after every trust_surface_change the trust records are byte-identical and both workspaces stay trusted' "$R/bridge/surfacetest.err" \
  eval "trust_same && js '$GOJO_STATE_DIR/trust.json' 'Object.keys(j.workspaces).length===2'"
t '... the messages never carry the value' "" eval "! grep -qF -e '$LIT1' -e '$LIT2' -e '$LIT_PART' -e 'npm test' '$R/bridge/surface1.json' '$R/bridge/surface1.err' '$R/bridge/surface3.json' '$R/bridge/surface3.err' '$R/bridge/surfacesub.json' '$R/bridge/surfacesub.err' '$R/bridge/surfacenpm.json' '$R/bridge/surfacenpm.err'"
t 'no refused request wrote anything (workspace, registry, state, home)' "" eval '[[ "$(tree_sig)" == "$SIG0" ]]'
bridge set1 wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[],"nonce":"%s"}' "$V_S" "$NONCE")"
t 'env-set: a used name is stored (exit 0, changed names only)' "$R/bridge/set1.err" \
  eval "[[ $rc == 0 ]] && js '$R/bridge/set1.json' 'j.schema===1 && JSON.stringify(j.changed)===JSON.stringify({set:[\"SHARED_TOKEN\"],cleared:[]})'"
t '... in the override store only (0600), never $HOME/.gojo.json' "" \
  eval "printf '{\"SHARED_TOKEN\":\"%s\",\"ALPHA_KEY\":\"%s\"}' '$V_S' '$V_A' | store_has && mode600 '$GOJO_SECRETS_FILE' && [[ ! -e '$HOME/.gojo.json' ]]"
t '... and wrote nothing else (workspace, domain files, registry, state, home)' "" eval '[[ "$(tree_sig)" == "$SIG0" ]]'
ROWS_JS='const s=Object.fromEntries(j.mcp.servers.map(x=>[x.name,Object.fromEntries((x.env||[]).map(r=>[r.name,r]))]));'
t 'env rows: required/stored/used_by per server; shared names list every user' "$R/bridge/set1.json" js "$R/bridge/set1.json" "$ROWS_JS"'
  s.alpha.ALPHA_KEY.required===true && s.alpha.ALPHA_KEY.stored===true && JSON.stringify(s.alpha.ALPHA_KEY.used_by)==="[\"alpha\"]"
  && s.alpha.ENVONLY_TOKEN.stored===false && s.alpha.ENVONLY_TOKEN.required===false
  && s.beta.SHARED_TOKEN.stored===true && JSON.stringify(s.beta.SHARED_TOKEN.used_by)==="[\"beta\",\"gamma\"]"
  && s.gamma.GAMMA_KEY.required===true && s.gamma.GAMMA_KEY.stored===false'
t 'env rows: settable for a selected route (C8), not_selected for an unselected one (C13)' "$R/bridge/set1.json" js "$R/bridge/set1.json" "$ROWS_JS"'
  s.alpha.ALPHA_KEY.settable===true && s.alpha.ALPHA_KEY.reason===null && s.beta.SHARED_TOKEN.settable===true
  && s.gamma.SHARED_TOKEN.settable===true && s.gamma.GAMMA_KEY.settable===false && s.gamma.GAMMA_KEY.reason==="not_selected"'
t 'env rows never offer a denied or gateway-environment name (HTTPS_PROXY, GOJO_X_TOKEN, LD_PRELOAD, NODE_OPTIONS)' "$R/bridge/set1.json" \
  js "$R/bridge/set1.json" '!/"(HTTPS_PROXY|GOJO_X_TOKEN|LD_PRELOAD|NODE_OPTIONS|GOJO_X_REQUIRED)"/.test(JSON.stringify(j.mcp.servers))'
printf '%s\n%s\n' "$V_A" "$V_S" | python3 -I -c '
import hashlib, hmac, json, sys
doc = json.load(open(sys.argv[1])); key = bytes.fromhex(sys.argv[2])
a, s = sys.stdin.read().split("\n")[:2]
want = {"ALPHA_KEY": hmac.new(key, a.encode(), hashlib.sha256).hexdigest(),
        "SHARED_TOKEN": hmac.new(key, s.encode(), hashlib.sha256).hexdigest()}
sys.exit(0 if doc.get("env_digests") == want else 1)' "$R/bridge/set1.json" "$NONCE"
rc_h=$?
t 'env_digests = HMAC-SHA256(key = the 32 nonce bytes, stored value) for every stored name, and only those (C7)' "$R/bridge/set1.json" eval "[[ $rc_h == 0 ]]"
bridge set-nononce wsone env-set "$(printf '{"set":{"SHARED_TOKEN":"%s"},"clear":[]}' "$V_S")"
t 'without a nonce there are no digests' "$R/bridge/set-nononce.err" eval "[[ $rc == 0 ]] && js '$R/bridge/set-nononce.json' '!(\"env_digests\" in j)'"
bridge ws1 wsone workspace "$(printf '{"nonce":"%s"}' "$NONCE")"
t 'the workspace op carries the same env rows and digests for a nonce' "$R/bridge/ws1.err" \
  eval "[[ $rc == 0 ]] && js '$R/bridge/ws1.json' 'j.mcp.servers.some(s=>(s.env||[]).some(r=>r.name===\"ALPHA_KEY\" && r.stored===true && r.settable===true)) && typeof j.env_digests.ALPHA_KEY===\"string\"'"
# mcp.enabled only gates gojo sync starting the gateway: a workspace that selects
# routes with it off (gojo mcp up by hand) still lists its servers and variables.
cp "$W1/domain.json" "$R/w1-domain.json"
python3 -I -c 'import json,sys; p=sys.argv[1]; d=json.load(open(p)); d["mcp"]["enabled"]=False; open(p,"w").write(json.dumps(d)+"\n")' "$W1/domain.json"
bridge ws1off wsone workspace "$(printf '{}')"
cp "$R/w1-domain.json" "$W1/domain.json"
t 'mcp.enabled false with selected routes: the workspace op still lists them with their env rows' "$R/bridge/ws1off.err" \
  eval "[[ $rc == 0 ]] && js '$R/bridge/ws1off.json' 'j.mcp.servers.some(s=>s.name===\"alpha\" && (s.env||[]).some(r=>r.name===\"ALPHA_KEY\" && r.settable===true))'"
t 'wsone domain.json restored byte for byte' '' cmp -s "$R/w1-domain.json" "$W1/domain.json"
bridge ws3 wsthree workspace "$(printf '{}')"
node --input-type=module - "$R/bridge/ws3.json" "$R/placement-want.json" > "$R/placement-bridge.json" 2> "$R/placement-bridge.err" <<'JS'
import fs from 'node:fs';
const [docFile, wantFile] = process.argv.slice(2);
let doc = {};
try { doc = JSON.parse(fs.readFileSync(docFile, 'utf8')); } catch { /* reported below */ }
const want = JSON.parse(fs.readFileSync(wantFile, 'utf8'));
const rows = new Map();
for (const s of doc.mcp?.servers || []) for (const r of s.env || []) rows.set(r.name, r);
const wrong = Object.entries(want.wsthree).filter(([n, reason]) => !rows.has(n) || rows.get(n).reason !== reason || rows.get(n).settable !== (reason === null))
  .map(([n, reason]) => `${n}: want ${reason}, got ${rows.has(n) ? `${rows.get(n).settable}/${rows.get(n).reason}` : 'no row'}`);
const risky = (doc.mcp?.servers || []).find((s) => s.name === 'risky') || {};
process.stdout.write(JSON.stringify({ wrong, deniedRows: want.denied.filter((n) => rows.has(n)), riskyMissing: risky.missing || null }));
JS
t 'bridge rows: each name carries the placement reason (unsafe_slot / settable) of the selected routes (C9(a), C12)' \
  "$R/placement-bridge.json" js "$R/placement-bridge.json" 'j.wrong.length===0'
t 'bridge rows: a required denied name gets no row and stays in missing (C13)' "$R/placement-bridge.json" \
  js "$R/placement-bridge.json" 'j.deniedRows.length===0 && Array.isArray(j.riskyMissing) && j.riskyMissing.includes("GOJO_X_REQUIRED")'
bridge clear1 wsone env-set "$(printf '{"clear":["SHARED_TOKEN"]}')"
t 'env-set clear removes the name from the store' "$R/bridge/clear1.err" \
  eval "[[ $rc == 0 ]] && printf '{\"SHARED_TOKEN\":null,\"ALPHA_KEY\":\"%s\"}' '$V_A' | store_has"
bridge clear2 wsone env-set "$(printf '{"clear":["SHARED_TOKEN"]}')"
t 'clearing a name that is not stored is a listed no-op (C5, C7)' "$R/bridge/clear2.err" \
  eval "[[ $rc == 0 ]] && js '$R/bridge/clear2.json' 'JSON.stringify(j.changed)===JSON.stringify({set:[],cleared:[\"SHARED_TOKEN\"]})'"
t 'the bridge printed no value (stdout or stderr of every call)' "" no_sent "$R/bridge"

# ── 3. through the console of a real gateway ────────────────────────────────
(cd "$W1" && ENVONLY_TOKEN="$V_SHELL" G mcp up < /dev/null > "$R/up.log" 2>&1); rc=$?
t 'gojo mcp up serves wsone (stored A, ENVONLY_TOKEN only in the shell)' "$R/up.log" \
  eval "[[ $rc == 0 ]] && curl -s --max-time 10 -H \"Authorization: Bearer \$(cat '$GOJO_MCP_TOKEN_FILE')\" '$URL/' | grep -q '\"console\"'"
login() {  # sets SID, CSRF, CK, WH
  rm -f "$R/opened.log"; G console open > "$R/open.log" 2>&1
  local link; link=$(head -1 "$R/opened.log" 2>/dev/null)
  curl -s -D "$R/http/login.h" -o "$R/http/login.html" --max-time 10 "$link"
  SID=$(sed -n 's/^[Ss]et-[Cc]ookie: gojo_console=\([^;]*\).*/\1/p' "$R/http/login.h" | tr -d '\r' | head -1)
  CSRF=$(sed -n 's/.*content="0;url=\/#csrf=\([A-Za-z0-9_-]*\)".*/\1/p' "$R/http/login.html" | head -1)
  CK=(-H "Cookie: gojo_console=$SID")
  WH=("${CK[@]}" -H 'Content-Type: application/json' -H "X-Gojo-CSRF: $CSRF" -H 'X-Requested-With: gojo-console' -H "Origin: $URL" -H 'Sec-Fetch-Site: same-origin')
}
login
t 'signed in to the console (session + CSRF)' "$R/open.log" eval "[[ -n '$SID' && -n '$CSRF' ]]"
n=0
# envpost WS BODY [curl args...]: BODY via stdin; answer in $R/http/env-$n.json, status in $st
envpost() { local ws=$1 body=$2; shift 2; n=$((n+1)); st=$(curl -s -o "$R/http/env-$n.json" -w '%{http_code}' --max-time 60 "$@" --data-binary @- "$URL/_console/api/v1/workspaces/$ws/env" < <(printf '%s' "$body")); }
wsget() { n=$((n+1)); curl -s -o "$R/http/ws-$n.json" --max-time 30 "${CK[@]}" "$URL/_console/api/v1/workspaces/$1"; WSDOC="$R/http/ws-$n.json"; }
row() { printf '(()=>{const s=(j.mcp.servers||[]).find(x=>x.name==="%s");return ((s&&s.env)||[]).find(r=>r.name==="%s")||{}})()' "$1" "$2"; }
SERVED_FALSE='(j.mcp.servers||[]).filter(s=>["alpha","beta"].includes(s.name)).flatMap(s=>s.env||[]).every(r=>r.restart_needed===false) && j.mcp.restart_needed===false'
curl -s -o "$R/http/session.json" --max-time 10 "${CK[@]}" "$URL/_console/api/v1/session"
t 'the session offers features.env_write' "$R/http/session.json" js "$R/http/session.json" 'j.features && j.features.env_write===true'
wsget wsone
t 'served workspace, A stored at launch: ALPHA_KEY stored, present, not stale (Node and Python agree on the C7 digest)' "$WSDOC" \
  js "$WSDOC" "const r=$(row alpha ALPHA_KEY); r.stored===true && r.present===true && r.restart_needed===false && j.mcp.restart_needed===false"
t 'ENVONLY_TOKEN only in the gateway environment: present, not stored, not stale' "$WSDOC" \
  js "$WSDOC" "const r=$(row alpha ENVONLY_TOKEN); r.stored===false && r.present===true && r.restart_needed===false"
t 'an unselected route (gamma): settable false, not_selected, present and restart_needed null (C1, C8)' "$WSDOC" \
  js "$WSDOC" "const r=$(row gamma GAMMA_KEY); r.settable===false && r.reason==='not_selected' && r.present===null && r.restart_needed===null"
t 'the page carries no digest' "$WSDOC" js "$WSDOC" '!JSON.stringify(j).includes("env_digests")'
# A change made outside the console (as a terminal would): the digest rule
store_put ALPHA_KEY "$V_B"
wsget wsone
t 'the store edited outside the console to B: restart_needed true (row and mcp)' "$WSDOC" \
  js "$WSDOC" "$(row alpha ALPHA_KEY).restart_needed===true && j.mcp.restart_needed===true"
store_put ALPHA_KEY "$V_A"
wsget wsone
t '... and back to A: not stale' "$WSDOC" js "$WSDOC" "$(row alpha ALPHA_KEY).restart_needed===false && j.mcp.restart_needed===false"
envpost wsone "$(printf '{"set":{"ALPHA_KEY":"%s"}}' "$V_B")" "${WH[@]}"
E1=$R/http/env-$n.json
t 'set B through the console: 200, restart_needed true' "$E1" \
  js "$E1" "const r=$(row alpha ALPHA_KEY); '$st'==='200' && r.restart_needed===true && j.mcp.restart_needed===true && j.restart_command==='gojo mcp restart'"
t '... B is in the override store (0600), $HOME/.gojo.json does not exist' "" \
  eval "printf '{\"ALPHA_KEY\":\"%s\"}' '$V_B' | store_has && mode600 '$GOJO_SECRETS_FILE' && [[ ! -e '$HOME/.gojo.json' ]]"
envpost wsone "$(printf '{"set":{"ALPHA_KEY":"%s"}}' "$V_A")" "${WH[@]}"
t 'set A again (the value the gateway runs with): still restart_needed until a restart (C9(b))' "$R/http/env-$n.json" \
  js "$R/http/env-$n.json" "const r=$(row alpha ALPHA_KEY); '$st'==='200' && r.restart_needed===true && j.mcp.restart_needed===true"
wsget wsone
t '... and the workspace page agrees' "$WSDOC" js "$WSDOC" "$(row alpha ALPHA_KEY).restart_needed===true && j.mcp.restart_needed===true"
envpost wsone '{"clear":["ENVONLY_TOKEN"]}' "${WH[@]}"
t 'clear a name the gateway holds from its environment: restart_needed true' "$R/http/env-$n.json" \
  js "$R/http/env-$n.json" "const r=$(row alpha ENVONLY_TOKEN); '$st'==='200' && r.stored===false && r.present===true && r.restart_needed===true"
envpost wsone '{"clear":["SHARED_TOKEN"]}' "${WH[@]}"
t 'clear a name neither stored nor held by the gateway: restart_needed false (C19: written AND (stored OR present))' "$R/http/env-$n.json" \
  js "$R/http/env-$n.json" "const r=$(row beta SHARED_TOKEN); '$st'==='200' && r.stored===false && r.present===false && r.restart_needed===false"
envpost wsone "$(printf '{"set":{"GAMMA_KEY":"%s"}}' "$V_G")" "${WH[@]}"
t 'a name only an unselected route uses: 400 unknown_variable naming gojo add-mcp gamma' "$R/http/env-$n.json" \
  eval "[[ $st == 400 ]] && js '$R/http/env-$n.json' 'j.error.code===\"unknown_variable\" && j.error.message.includes(\"gojo add-mcp gamma\")'"
envpost wstwo "$(printf '{"set":{"ALPHA_KEY":"%s"}}' "$V_G")" "${WH[@]}"
t 'the untrusted workspace: 403 untrusted_workspace' "$R/http/env-$n.json" \
  eval "[[ $st == 403 ]] && js '$R/http/env-$n.json' 'j.error.code===\"untrusted_workspace\"'"
envpost wsone "$(printf '{"set":{"NOT_DECLARED_KEY":"%s"}}' "$V_G")" "${WH[@]}"
t 'an unknown name: 400 unknown_variable' "$R/http/env-$n.json" eval "[[ $st == 400 ]] && js '$R/http/env-$n.json' 'j.error.code===\"unknown_variable\"'"
envpost wsone "$(printf '{"set":{"NODE_OPTIONS":"%s"}}' "$V_G")" "${WH[@]}"
t 'a denied name the catalog declares: 400 denied_variable' "$R/http/env-$n.json" \
  eval "[[ $st == 400 ]] && js '$R/http/env-$n.json' 'j.error.code===\"denied_variable\"'"
envpost wsone "$(printf '{"set":{"ALPHA_KEY":"%s\\tX"}}' "$V_G")" "${WH[@]}"
t 'a value with a tab: 400 invalid_value (C9(d), C10)' "$R/http/env-$n.json" \
  eval "[[ $st == 400 ]] && js '$R/http/env-$n.json' 'j.error.code===\"invalid_value\"'"
envpost wsone "$(printf '{"set":{"SHARED_TOKEN":"%s"}}' "$LIT1")" "${WH[@]}"
t 'a value that would move a trust digest: 409 trust_surface_change, the value not echoed' "$R/http/env-$n.json" \
  eval "[[ $st == 409 ]] && js '$R/http/env-$n.json' 'j.error.code===\"trust_surface_change\"' && ! grep -qF -- '$LIT1' '$R/http/env-$n.json'"
envpost wsone "$(printf '{"set":{"ALPHA_KEY":"%s"}}' "$V_G")" "${CK[@]}" -H 'Content-Type: application/json' -H 'X-Requested-With: gojo-console' -H "Origin: $URL" -H 'Sec-Fetch-Site: same-origin'
t 'no CSRF token: 403' "$R/http/env-$n.json" eval "[[ $st == 403 ]]"
envpost wsone "$(printf '{"set":{"ALPHA_KEY":"%s"}}' "$V_G")" "${CK[@]}" -H 'Content-Type: application/json' -H "X-Gojo-CSRF: $CSRF" -H 'X-Requested-With: gojo-console' -H 'Origin: http://evil.example' -H 'Sec-Fetch-Site: cross-site'
t 'cross-site: 403' "$R/http/env-$n.json" eval "[[ $st == 403 ]]"
t 'none of the refusals changed the store' "" eval "printf '{\"ALPHA_KEY\":\"%s\",\"GAMMA_KEY\":null,\"SHARED_TOKEN\":null,\"NODE_OPTIONS\":null}' '$V_A' | store_has"
# a refresh job, so job records exist for the sweep
n=$((n+1)); curl -s -o "$R/http/job-$n.json" --max-time 30 "${WH[@]}" --data-binary '{}' "$URL/_console/api/v1/workspaces/wsone/refresh"
JOB=$(node -e 'try{process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).job.id)}catch{}' "$R/http/job-$n.json")
for _ in $(seq 1 120); do
  curl -s -o "$R/http/jobstate.json" --max-time 10 "${CK[@]}" "$URL/_console/api/v1/jobs/$JOB"
  js "$R/http/jobstate.json" '["succeeded","failed"].includes(j.job.state)' 2>/dev/null && break; sleep 0.5
done
t 'a refresh job runs to the end (its record is part of the sweep)' "$R/http/jobstate.json" js "$R/http/jobstate.json" '["succeeded","failed"].includes(j.job.state)'
ps -ww -axo args= > "$R/ps-running.txt" 2>/dev/null
t 'no process argv carries a value while the gateway runs' "" eval "! grep -qF -- '$SENT' '$R/ps-running.txt'"
rm -f "$R/ps-running.txt"
# restart re-reads the store: the hint is truthful afterwards
G mcp restart < /dev/null > "$R/restart.log" 2>&1; rc=$?
t 'gojo mcp restart' "$R/restart.log" eval "[[ $rc == 0 ]]"
login
wsget wsone
t 'right after gojo mcp restart: ALPHA_KEY present, every served row and mcp.restart_needed false' "$WSDOC" \
  js "$WSDOC" "const r=$(row alpha ALPHA_KEY); r.present===true && r.stored===true && $SERVED_FALSE"
store_put ALPHA_KEY "$V_B"
wsget wsone
t 'after the restart a store edited outside the console still flips restart_needed ...' "$WSDOC" \
  js "$WSDOC" "$(row alpha ALPHA_KEY).restart_needed===true && j.mcp.restart_needed===true"
store_put ALPHA_KEY "$V_A"
wsget wsone
t '... and back' "$WSDOC" js "$WSDOC" "$SERVED_FALSE"
# C26: an error never echoes a client-chosen string, so the stored-value scrub cannot be used as
# an oracle (a right guess used to come back as <redacted>, a wrong one verbatim). Two stored
# values, set through the console; then a right and a wrong guess must get identical answers.
login
envpost wsone '{"set":{"SHARED_TOKEN":"hunter22","ENVONLY_TOKEN":"HUNTER22X"}}' "${WH[@]}"
t 'C26 setup: hunter22 and HUNTER22X stored through the console' "$R/http/env-$n.json" eval "[[ $st == 200 ]]"
oracle_get() { curl -s -o "$R/http/$1.json" -w '%{http_code}' --max-time 30 "${CK[@]}" "$URL/_console/api/v1/workspaces/$1"; }
ST22=$(oracle_get xhunter22x); ST21=$(oracle_get xhunter21x)
t 'C26: GET /workspaces/xhunter22x and /workspaces/xhunter21x answer byte-identically, without <redacted>' "$R/http/xhunter22x.json" \
  eval "[[ $ST22 == $ST21 && $ST22 != 200 ]] && cmp -s '$R/http/xhunter22x.json' '$R/http/xhunter21x.json' && ! grep -qF '<redacted>' '$R/http/xhunter22x.json' '$R/http/xhunter21x.json'"
for pair in LD_HUNTER22X/LD_HUNTER21X XHUNTER22XY/XHUNTER21XY; do
  right=${pair%/*} wrong=${pair#*/}
  envpost wsone "$(printf '{"set":{"%s":"v1234abcd"}}' "$right")" "${WH[@]}"; st_r=$st f_r="$R/http/env-$n.json"
  envpost wsone "$(printf '{"set":{"%s":"v1234abcd"}}' "$wrong")" "${WH[@]}"; st_w=$st f_w="$R/http/env-$n.json"
  t "C26: env-set of $right and $wrong (a denied or unknown name holding a stored value or not) answer byte-identically, without <redacted>" "$f_r" \
    eval "[[ $st_r == 400 && $st_r == $st_w ]] && cmp -s '$f_r' '$f_w' && ! grep -qF '<redacted>' '$f_r' '$f_w'"
done
# the same for an unknown request field and an MCP server name that is not a catalog route
envpost wsone '{"set":{},"xhunter22x":1}' "${WH[@]}"; st_r=$st f_r="$R/http/env-$n.json"
envpost wsone '{"set":{},"xhunter21x":1}' "${WH[@]}"; st_w=$st f_w="$R/http/env-$n.json"
t 'C26: an unknown request field xhunter22x / xhunter21x: the same 400, byte-identical, without <redacted>' "$f_r" \
  eval "[[ $st_r == 400 && $st_r == $st_w ]] && cmp -s '$f_r' '$f_w' && ! grep -qF '<redacted>' '$f_r' '$f_w'"
client_set() { n=$((n+1)); st=$(curl -s -o "$R/http/client-$n.json" -w '%{http_code}' --max-time 30 "${WH[@]}" --data-binary '{"enabled":false}' "$URL/_console/api/v1/workspaces/wsone/mcp/$1/clients/cursor"); }
client_set xhunter22x; st_r=$st f_r="$R/http/client-$n.json"
client_set xhunter21x; st_w=$st f_w="$R/http/client-$n.json"
t 'C26: client-set on MCP server xhunter22x / xhunter21x (not catalog routes): the same refusal, byte-identical, without <redacted>' "$f_r" \
  eval "[[ $st_r != 200 && $st_r == $st_w ]] && cmp -s '$f_r' '$f_w' && ! grep -qF '<redacted>' '$f_r' '$f_w'"

# ── 4. the sentinel sweep: only the temp store holds a value ────────────────
curl -s -o "$R/http/session2.json" --max-time 10 "${CK[@]}" "$URL/_console/api/v1/session"
G mcp down > "$R/down.log" 2>&1
HITS=$(grep -rlF -- "$SENT" "$R" 2>/dev/null | grep -vxF "$GOJO_SECRETS_FILE")
t 'sweep of the temp tree (HTTP answers, bridge output, engine log, state, job records, workspace, home, client configs): only the store holds a value' "" \
  eval "[[ -z '$HITS' ]] && grep -qF -- '$SENT' '$GOJO_SECRETS_FILE'"
[[ -n $HITS ]] && printf '  hit: %s\n' $HITS >&2
REPO_HITS=$(grep -rlF --exclude-dir=.git --exclude-dir=node_modules -e "$SENT" -e "$LIT1" -e "$LIT2" "$SOURCE" 2>/dev/null)
t 'nothing was written into the package (console bundle, src, mcp)' "" eval "[[ -z '$REPO_HITS' ]]"
t 'the store sits in the override file only: $HOME/.gojo.json never appeared' "" eval "[[ ! -e '$HOME/.gojo.json' ]]"
STORE_DIR_LIST=$(cd "$R/store" && find . -mindepth 1 | sort | tr '\n' ' ')
t 'the store directory holds the store only: no <store>.lock, .bak or temp file left behind (security-review #7)' "" \
  eval "[[ '$STORE_DIR_LIST' == './secrets.json ' ]]"
[[ $STORE_DIR_LIST == './secrets.json ' ]] || echo "  store dir: $STORE_DIR_LIST" >&2
t 'no refused trust-literal value reached the store' "" eval "! grep -qF -e '$LIT1' -e '$LIT2' '$GOJO_SECRETS_FILE'"

# ── 5. UI (sources and the committed bundle) ────────────────────────────────
node --input-type=module - "$SOURCE" > "$R/ui.json" 2> "$R/ui.err" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[2];
const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
const src = walk(path.join(root, 'ui', 'src')).filter((f) => /\.(m?jsx?|css|html)$/.test(f));
const bundle = walk(path.join(root, 'mcp', 'console')).filter((f) => /\.(js|css|html|json)$/.test(f));
const read = (f) => fs.readFileSync(f, 'utf8');
const phrases = ['deprecated alias', 'legacy urls', 'no legacy alias'];
const aliasHits = [...src, ...bundle].flatMap((f) => phrases.filter((p) => read(f).toLowerCase().includes(p)).map((p) => `${path.relative(root, f)}: ${p}`));
// every <input ... type="password" ...> element in the sources
const inputs = src.flatMap((f) => [...read(f).matchAll(/<input\b[^>]*?type=["']password["'][^>]*>/gs)].map((m) => ({ f: path.relative(root, f), tag: m[0] })));
// C9(g) + C12: autocomplete off (not new-password), every password-manager opt-out, spellCheck off, never prefilled
const wants = [/autoComplete=["']off["']/, /data-1p-ignore\b/, /data-lpignore=["']true["']/, /data-form-type=["']other["']/,
  /data-bwignore\b/, /spellCheck=\{false\}|spellCheck=["']false["']/];
const badInputs = inputs.filter(({ tag }) => !wants.every((re) => re.test(tag)) || /defaultValue=|new-password/.test(tag))
  .map(({ f, tag }) => `${f}: ${tag.replace(/\s+/g, ' ')}`);
// no <form> with a username (or email) field around a password input
const formFiles = [...new Set(inputs.map((i) => i.f))].filter((f) => /<form\b/.test(read(path.join(root, f)))
  && /autoComplete=["'](username|email)["']|name=["'](username|user|email)["']|type=["']email["']/.test(read(path.join(root, f))));
const bundleJs = bundle.filter((f) => f.endsWith('.js'));
const bundleNewPassword = bundleJs.filter((f) => read(f).includes('new-password')).map((f) => path.relative(root, f));
const bundleOptOut = bundleJs.some((f) => read(f).includes('data-1p-ignore') && read(f).includes('data-bwignore'));
const storageWrites = src.flatMap((f) => [...read(f).matchAll(/(session|local)Storage\.setItem\(([^,]+),/g)].map((m) => `${path.relative(root, f)}: ${m[0]}`));
const consoleLogs = src.filter((f) => /console\.(log|debug|info)\(/.test(read(f))).map((f) => path.relative(root, f));
const envWrite = src.some((f) => read(f).includes('env_write'));
process.stdout.write(JSON.stringify({ aliasHits, inputs: inputs.length, badInputs, formFiles, bundleNewPassword, bundleOptOut, storageWrites, consoleLogs, envWrite }));
JS
t 'UI: "deprecated alias", "Legacy URLs" and "no legacy alias" are gone from ui/src and the bundle' "$R/ui.json" js "$R/ui.json" 'j.aliasHits.length===0'
t 'UI: the variable editor has a password input' "$R/ui.json" js "$R/ui.json" 'j.inputs>=1'
t 'UI: every password input has autoComplete="off", data-1p-ignore, data-lpignore, data-form-type="other", data-bwignore, spellCheck false and no defaultValue (C9(g), C12)' \
  "$R/ui.json" js "$R/ui.json" 'j.badInputs.length===0'
t 'UI: no password input sits in a <form> with a username or email field' "$R/ui.json" js "$R/ui.json" 'j.formFiles.length===0'
t 'UI bundle: built with the password-manager opt-outs and without new-password' "$R/ui.json" \
  js "$R/ui.json" 'j.bundleOptOut===true && j.bundleNewPassword.length===0'
t 'UI: web storage holds only the CSRF token key' "$R/ui.json" \
  js "$R/ui.json" 'j.storageWrites.every(s=>/gojo-console-csrf|CSRF_KEY|csrfKey/.test(s)) && !j.storageWrites.some(s=>/localStorage/.test(s))'
t 'UI: no console.log/debug/info in the sources' "$R/ui.json" js "$R/ui.json" 'j.consoleLogs.length===0'
t 'UI: the editor is gated on features.env_write' "$R/ui.json" js "$R/ui.json" 'j.envWrite===true'

if (( failed )); then echo "FAIL: $failed of $((pass+failed)) console-env checks failed"; exit 1; fi
echo "PASS: $pass console-env tests"
