#!/bin/bash
# All MCP catalogs are merged deterministically. The gateway is described and
# clients are registered, but no gateway is started and no real server is called.
set -uo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-catalogs.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-catalogs.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle; mkdir -p "$B" "$R/home"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{profiles,mcp,skills,src} "$B/"
WS="$R/work space"; export GOJO_WORKSPACE="$WS"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_MCP_PORT=39177 GOJO_MCP_GATEWAY=http://127.0.0.1:39177 GOJO_MCP_NODE="$(command -v node)"
unset GOJO_MCP_PACKAGES GOJO_MCP_SYNC_CLIENTS
P="$WS/.gojo/profiles/catalog-test"; mkdir -p "$P" "$WS/.gojo/mcp"
cat > "$B/mcp-catalog.json" <<'JSON'
{"servers":{"shared":{"url":"https://base.invalid/shared"},"base-only":{"url":"https://base.invalid/only"}}}
JSON
cat > "$P/gojo.json" <<'JSON'
{"schemaVersion":1,"name":"catalog-test","version":"1","features":{},"sync":{"mcp":false,"plugins":false}}
JSON
cat > "$P/mcp-catalog.json" <<'JSON'
{"servers":{"shared":{"url":"https://environment.invalid/shared"},"env-only":{"url":"https://environment.invalid/only","requiredEnv":["CATALOG_TEST_SECRET"]}}}
JSON
cat > "$WS/.gojo/mcp/catalog.json" <<'JSON'
{"servers":{"shared":{"url":"https://workspace.invalid/shared"},"ws-only":{"command":["./ws server.js"]},"catalog-test-shared":{"url":"https://workspace.invalid/reserved"}}}
JSON
printf '%s\n' '{"profile":"catalog-test","repositories":{"submodules":false},"mcp":{"enabled":false,"servers":["shared","env-only"]}}' > "$WS/domain.json"
touch "$WS/.gojo/mcp/ws server.js"
git -C "$WS" init -q
G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
cd "$R"

G mcps --json > "$R/mcps.json" 2> "$R/mcps.err" || { cat "$R/mcps.err"; fail 'mcps'; }
node - "$R/mcps.json" <<'JS' && ok 'base, environment and workspace catalogs all appear with deterministic collision aliases' || fail 'merged inventory'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(p.catalogs.length, 3);
assert.deepEqual(p.catalogs.map((c) => c.kind), ['base', 'environment', 'workspace']);
const names = p.servers.map((s) => s.name);
assert.deepEqual(names, ['base-only', 'base-shared', 'catalog-test-shared', 'catalog-test-shared-2', 'env-only', 'shared', 'ws-only']);
assert.equal(p.servers.find((s) => s.name === 'ws-only').kind, 'stdio');
assert.deepEqual(p.servers.filter((s) => s.needed).map((s) => s.name), ['env-only', 'shared']);
assert.equal(p.aliases.length, 2); assert.deepEqual(p.unknown, []);
JS
! grep -q 'is ignored' "$R/mcps.err" && ok 'the workspace catalog is loaded, not rejected as legacy' || fail 'workspace catalog ignored'

G mcp manifest --all > "$R/manifest.json" 2> "$R/manifest.err" || { cat "$R/manifest.err"; fail 'manifest'; }
node - "$R/manifest.json" <<'JS' && ok 'the engine accepts the aliases and describes every route with its original definition' || fail 'engine manifest'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const byName = Object.fromEntries(p.servers.map((s) => [s.name, s]));
assert.equal(p.servers.length, 7);
assert.equal(byName.shared.url, 'https://workspace.invalid/shared');
assert.equal(byName['catalog-test-shared-2'].url, 'https://environment.invalid/shared');
assert.equal(byName['base-shared'].url, 'https://base.invalid/shared');
assert.deepEqual(byName['ws-only'].command, ['./ws server.js']);
assert.equal(byName['env-only'].configured, false);
assert.deepEqual(p.servers.filter((s) => s.enabled).map((s) => s.name), ['env-only', 'shared']);
JS

# The engine still rejects unaliased duplicates; aliases are not silent overwrites.
if python3 -I "$B/mcp/engine.py" --describe --no-env-file --catalog "$B/mcp-catalog.json" --catalog "$P/mcp-catalog.json" --catalog "$WS/.gojo/mcp/catalog.json" > "$R/duplicate.log" 2>&1; then
  fail 'unaliased duplicate routes passed'
fi
grep -q 'route shared is defined in both' "$R/duplicate.log" && ok 'the engine still rejects a duplicate when no alias was supplied' || { cat "$R/duplicate.log"; fail 'duplicate diagnostic'; }

python3 -I - "$B/mcp/engine.py" "$WS/.gojo/mcp/catalog.json" <<'PY' && ok 'an aliased stdio route keeps paths relative to its own catalog, including spaces' || fail 'alias path resolution'
import importlib.util, pathlib, sys
engine_file, catalog = sys.argv[1:]
spec = importlib.util.spec_from_file_location('gojo_engine_alias_test', engine_file)
engine = importlib.util.module_from_spec(spec); spec.loader.exec_module(engine)
path = pathlib.Path(catalog).resolve()
servers, _, _, _, _ = engine.load_profile([path], aliases={str(path): {'ws-only': 'renamed'}})
assert servers['renamed']['command'][0] == str(path.parent / 'ws server.js'), servers['renamed']
assert 'ws-only' not in servers
PY

G mcp use --all > "$R/all.log" 2>&1 < /dev/null || { cat "$R/all.log"; fail 'use --all'; }
node -e "const d=require('$WS/domain.local.json'); const expected=['base-only','base-shared','catalog-test-shared','catalog-test-shared-2','env-only','shared','ws-only']; if(JSON.stringify(d.mcp.servers)!==JSON.stringify(expected)) throw Error(JSON.stringify(d));" \
  && ok 'mcp use --all selects every route across all catalogs' || fail 'all selection'
grep -q 'missing credentials for env-only: CATALOG_TEST_SECRET' "$R/all.log" && ok 'enable-all reports unconfigured routes without inventing credentials' || fail 'missing credentials'
G mcp use --declared > "$R/declared.log" 2>&1 < /dev/null || { cat "$R/declared.log"; fail 'use --declared'; }
node -e "const d=require('$WS/domain.local.json'); if(JSON.stringify(d.mcp.servers)!==JSON.stringify(['env-only','shared'])) throw Error(JSON.stringify(d));" \
  && ok 'mcp use --declared retains the previous shared-set behavior' || fail 'declared selection'
G mcp use --all --declared > "$R/mixed.log" 2>&1 < /dev/null && fail 'conflicting selection flags passed' || grep -q 'mutually exclusive' "$R/mixed.log" && ok '--all and --declared are mutually exclusive'

G mcp use --all > /dev/null 2>&1 < /dev/null || fail 'reselect all'
G trust --workspace "$WS" > "$R/trust.log" 2>&1 || { cat "$R/trust.log"; fail 'trust'; }
G mcp clients > "$R/clients.log" 2>&1 || { cat "$R/clients.log"; fail 'clients'; }
node - "$WS/.mcp.json" <<'JS' && ok 'client registration uses the same unique one-segment route names' || fail 'client routes'
const assert = require('node:assert/strict');
const p = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const names = Object.keys(p.mcpServers).sort();
assert.deepEqual(names, ['base-only', 'base-shared', 'catalog-test-shared', 'catalog-test-shared-2', 'env-only', 'shared', 'ws-only']);
// 0.39.0: Claude Code gets the canonical /profile/<profile>/mcp/<name> URL like every other client.
assert.equal(p.mcpServers.shared.url, 'http://127.0.0.1:39177/profile/catalog-test/mcp/shared');
assert.equal(p.mcpServers['catalog-test-shared-2'].url, 'http://127.0.0.1:39177/profile/catalog-test/mcp/catalog-test-shared-2');
assert.ok(names.every((name) => !name.includes('/')));
JS
[[ ! -e "$R/state/mcp/logs/custom-mcps.pid" ]] && ok 'catalog merging and client registration never start the gateway' || fail 'gateway started'
node --input-type=module - "$B" "$WS" <<'JS' && ok 'workspace catalog routes are trust-hashed under their final aliased names' || fail 'catalog trust'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [bundle, ws] = process.argv.slice(2);
const { trustContext } = await import(`${bundle}/src/services/trust-gate.mjs`);
const { collectTrustSurface, diffTrustSurfaces } = await import(`${bundle}/src/trust.mjs`);
const before = collectTrustSurface(trustContext(ws));
assert.equal(before.resolvable, true, before.reasons.join('; '));
const routes = before.entries.filter((entry) => entry.kind === 'mcp-route').map((entry) => entry.id).sort();
assert.deepEqual(routes, ['base-only', 'base-shared', 'catalog-test-shared', 'catalog-test-shared-2', 'env-only', 'shared', 'ws-only']);
const file = `${ws}/.gojo/mcp/catalog.json`;
const original = fs.readFileSync(file, 'utf8');
try {
  const doc = JSON.parse(original);
  doc.servers['ws-only'].command = ['./changed.js'];
  fs.writeFileSync(file, JSON.stringify(doc));
  const after = collectTrustSurface(trustContext(ws));
  assert.notEqual(after.digest, before.digest);
  assert.ok(diffTrustSurfaces(before, after).changed.includes('mcp-route:ws-only'));
} finally { fs.writeFileSync(file, original); }
JS
echo "PASS: $pass mcp-catalogs tests"
