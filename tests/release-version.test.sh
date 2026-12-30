#!/bin/bash
# Verify release metadata against the source tree and what npm really ships.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-version.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-version.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R"/{home,negative,pack,extract}
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json"
export GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/workspaces" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=0
export npm_config_cache="$R/npm-cache" npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_STRICT GOJO_GIT_SSH AGENT_WORKSPACE_GIT_SSH
cd "$R"

check_version() {
  node --input-type=module - "$1" <<'JS'
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
const { version } = JSON.parse(read('package.json'));
assert.equal(execFileSync(process.execPath, [path.join(dir, 'gojo.mjs'), '--version'], { encoding: 'utf8' }), `gojo ${version}\n`);
if (process.env.GOJO_RELEASE_GATE === '1') {
  const heading = /^## (?:\[(\d+\.\d+\.\d+)\](?:[ \t]+-[^\r\n]+)?|(\d+\.\d+\.\d+))[ \t]*\r?$/m.exec(read('CHANGELOG.md'));
  assert.ok(heading, 'CHANGELOG.md needs a semver release heading');
  assert.equal(heading[1] || heading[2], version, 'CHANGELOG.md release version must match package.json');
  // The Claude Code plugin is versioned with the package: rebuild it with
  // node scripts/build-plugin.mjs when bumping.
  const plugin = path.join(dir, 'plugins', 'gojo', '.claude-plugin', 'plugin.json');
  if (fs.existsSync(plugin)) {
    assert.equal(JSON.parse(fs.readFileSync(plugin, 'utf8')).version, version, 'plugins/gojo version must match package.json (run node scripts/build-plugin.mjs)');
  }
}
JS
}
reject_mismatch() {
  if GOJO_RELEASE_GATE=1 check_version "$R/negative" >"$R/rejected.log" 2>&1; then
    echo "not ok - accepted a $1-only version change" >&2
    exit 1
  fi
  grep -Fq 'CHANGELOG.md release version must match package.json' "$R/rejected.log" || { cat "$R/rejected.log" >&2; exit 1; }
  echo "ok - rejected a $1-only version change"
}

check_version "$SOURCE"
echo 'ok - CLI and package versions agree'
if [[ ${GOJO_RELEASE_GATE:-} == 1 ]]; then echo 'ok - release gate: changelog and package versions agree'; fi
cp "$SOURCE"/{package.json,gojo.mjs,CHANGELOG.md} "$R/negative/"
cp -R "$SOURCE/src" "$R/negative/"
node - "$R/negative/CHANGELOG.md" <<'JS'
const fs = require('node:fs');
const file = process.argv[2];
const text = fs.readFileSync(file, 'utf8');
const latest = /^(## \[?)(\d+\.\d+\.\d+)(?=\]|[ \t]*\r?$)/m;
if (!latest.test(text)) throw new Error('No release heading to mutate');
fs.writeFileSync(file, text.replace(latest, (_, prefix, version) => `${prefix}${version === '99.99.99' ? '98.98.98' : '99.99.99'}`));
JS
GOJO_RELEASE_GATE=0 check_version "$R/negative"
reject_mismatch changelog
cp "$SOURCE/CHANGELOG.md" "$R/negative/"
node - "$R/negative/package.json" <<'JS'
const fs = require('node:fs');
const file = process.argv[2];
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
config.version = config.version === '99.99.99' ? '98.98.98' : '99.99.99';
fs.writeFileSync(file, JSON.stringify(config));
JS
reject_mismatch package.json
reject_metadata() {
  local rc=0
  node "$R/negative/gojo.mjs" --version >"$R/invalid-package.out" 2>"$R/invalid-package.err" || rc=$?
  [[ $rc == 1 && ! -s $R/invalid-package.out ]]
  grep -Eq '^error: .*package\.json.*reinstall gojo' "$R/invalid-package.err"
}
mv "$R/negative/package.json" "$R/saved-package.json"
reject_metadata
for invalid in '{' '{}' '{"version":"  "}'; do
  printf '%s' "$invalid" > "$R/negative/package.json"
  reject_metadata
done
echo 'ok - CLI rejects missing, malformed or blank package metadata with reinstall guidance'

(cd "$SOURCE" && npm pack --dry-run --json --offline --ignore-scripts --loglevel=error) >"$R/dry.json"
node - "$R/dry.json" <<'JS'
const assert = require('node:assert/strict');
const { files } = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'))[0];
for (const expected of ['package.json', 'gojo.mjs', 'src/version.mjs', 'CHANGELOG.md',
  'mcp/console/index.html', 'mcp/console/build-info.json']) {
  assert.ok(files.some(({ path }) => path === expected), `${expected} missing from npm pack`);
}
// The prebuilt console bundle ships; its sources and toolchain do not.
assert.ok(files.some(({ path }) => /^mcp\/console\/assets\/[^/]+\.js$/.test(path)), 'console JS bundle missing from npm pack');
assert.ok(files.some(({ path }) => /^mcp\/console\/assets\/[^/]+\.css$/.test(path)), 'console CSS bundle missing from npm pack');
const leaked = files.filter(({ path }) => path.startsWith('ui/') || path.includes('node_modules/'));
assert.deepEqual(leaked.map(({ path }) => path), [], 'ui/ sources or node_modules are in npm pack');
JS
echo 'ok - npm pack ships the prebuilt console bundle and nothing from ui/'
(cd "$SOURCE" && npm pack --json --offline --ignore-scripts --loglevel=error --pack-destination "$R/pack") >"$R/pack.json"
ARCHIVE=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"))[0].filename' "$R/pack.json")
tar -xzf "$R/pack/$ARCHIVE" -C "$R/extract"
PACKAGED="$R/extract/package"
check_version "$PACKAGED"
node "$PACKAGED/gojo.mjs" new gojo --no-plugins --no-mcp --team acme --user alice --yes >"$R/new.log" 2>&1 || { cat "$R/new.log"; exit 1; }
node - "$PACKAGED/package.json" "$GOJO_WORKSPACE_HOME/base/gojo/domain.lock.json" <<'JS'
const assert = require('node:assert/strict');
const read = (file) => JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
assert.equal(read(process.argv[3]).engine.version, read(process.argv[2]).version);
JS
echo 'ok - actual npm tarball reports the package version and writes it into the lock'
