#!/bin/bash
# Frozen-core / experimental mechanism (src/experimental.mjs) and the CI
# workflow policy that a failing suite is never retried.
set -euo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-experimental.XXXXXX")
trap 'rm -rf "$R"' EXIT

ok() { echo "ok - $1"; }

# ---- unit level: the resolver and its helpers -------------------------------
node --input-type=module - "$SOURCE" <<'JS'
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const source = process.argv[2];
const x = await import(pathToFileURL(path.join(source, 'src', 'experimental.mjs')).href);
const expectKeys = ['tasks', 'adoption', 'publish', 'herdr', 'artifacts', 'orca', 'foreach'];
const fails = (fn, pattern) => assert.throws(fn, (err) => err.name === 'UserError' && pattern.test(err.message), String(pattern));
const pass = (label) => console.log(`ok - ${label}`);

// canonical list
assert.deepEqual([...x.EXPERIMENTAL_KEYS], expectKeys);
assert.ok(Object.isFrozen(x.EXPERIMENTAL_KEYS) && Object.isFrozen(x.EXPERIMENTAL_FEATURES));
for (const feature of x.EXPERIMENTAL_FEATURES) assert.ok(feature.display && feature.summary, feature.key);
pass('canonical list has the seven plan keys');

// legacy default: no configuration at all means everything on
const legacy = x.resolveExperimental();
for (const key of expectKeys) {
  assert.equal(legacy.enabled(key), true, key);
  assert.equal(legacy.source(key), 'default', key);
}
assert.deepEqual(legacy.disabledKeys(), []);
assert.deepEqual(legacy.enabledKeys(), expectKeys);
const emptyBlocks = x.resolveExperimental({ domain: {}, profile: {}, domainLocal: {}, settings: {}, flag: '', env: '' });
assert.deepEqual(emptyBlocks.disabledKeys(), []);
pass('legacy default: omitted keys keep every feature enabled');

// explicit disable (team profile) and per-key independence
const team = x.resolveExperimental({ profile: Object.fromEntries(expectKeys.map((k) => [k, false])) });
assert.deepEqual(team.enabledKeys(), []);
assert.equal(team.source('tasks'), 'profile');
const partial = x.resolveExperimental({ domain: { tasks: false } });
assert.equal(partial.enabled('tasks'), false);
assert.equal(partial.enabled('publish'), true);
pass('explicit disable applies per key');

// precedence, strongest first
const all = (value) => Object.fromEntries(expectKeys.map((k) => [k, value]));
// each stronger layer beats everything weaker
let layers = {};
for (const [layer, value] of [['profile', false], ['domain', true], ['settings', false], ['domainLocal', true]]) {
  layers = { ...layers, [layer]: { tasks: value } };
  const r = x.resolveExperimental(layers);
  assert.equal(r.enabled('tasks'), value, `${layer} should win over weaker layers`);
  assert.equal(r.source('tasks'), layer);
}
// env enable beats a domain-local disable; flag beats env (both only enable)
const envBeats = x.resolveExperimental({ domainLocal: { tasks: false }, env: 'tasks' });
assert.equal(envBeats.enabled('tasks'), true);
assert.equal(envBeats.source('tasks'), 'env');
const flagBeats = x.resolveExperimental({ domainLocal: { tasks: false }, env: 'publish', flag: 'tasks' });
assert.equal(flagBeats.source('tasks'), 'flag');
assert.equal(flagBeats.enabled('publish'), true);
// an enable list affects only the keys it names
const onlyNamed = x.resolveExperimental({ profile: all(false), flag: 'tasks,publish' });
assert.deepEqual(onlyNamed.enabledKeys(), ['tasks', 'publish']);
assert.deepEqual(onlyNamed.disabledKeys(), ['adoption', 'herdr', 'artifacts', 'orca', 'foreach']);
// machine settings beats domain.json and profile; domain-local beats machine settings
const s = x.resolveExperimental({ profile: { tasks: false }, domain: { tasks: false }, settings: { tasks: true } });
assert.equal(s.source('tasks'), 'settings');
const l = x.resolveExperimental({ settings: { tasks: true }, domainLocal: { tasks: false } });
assert.equal(l.enabled('tasks'), false);
assert.equal(l.source('tasks'), 'domainLocal');
pass('precedence: flag > env > domain.local > settings > domain > profile > default');

// unknown names fail with a clear error that lists the valid ones
fails(() => x.resolveExperimental({ flag: 'tasks,nope' }), /unknown feature in --experimental "nope"; valid features: tasks, adoption, publish, herdr, artifacts, orca, foreach/);
fails(() => x.resolveExperimental({ env: 'bogus' }), /unknown feature in GOJO_EXPERIMENTAL "bogus"/);
fails(() => x.resolveExperimental({ domain: { taskz: true } }), /unknown feature in domain\.json experimental "taskz"/);
fails(() => x.resolveExperimental({ profile: { x: false } }), /profile gojo\.json experimental/);
fails(() => x.resolveExperimental({ settings: { x: false } }), /settings experimental/);
fails(() => x.resolveExperimental({ domainLocal: { x: false } }), /domain\.local\.json experimental/);
fails(() => x.assertExperimentalKey('Tasks'), /unknown experimental feature "Tasks"; valid features: /);
fails(() => x.assertExperimentalKey('__proto__'), /unknown experimental feature/);
fails(() => x.resolveExperimental().enabled('nope'), /unknown experimental feature "nope"/);
pass('unknown names are rejected and the valid list is named');

// non-boolean and malformed blocks fail
for (const bad of ['yes', 1, 0, null, 'false', {}, []]) {
  fails(() => x.resolveExperimental({ domain: { tasks: bad } }), /domain\.json experimental\.tasks must be true or false/);
}
fails(() => x.resolveExperimental({ domain: ['tasks'] }), /must be an object of feature: true\|false/);
fails(() => x.resolveExperimental({ domain: 'tasks' }), /must be an object/);
fails(() => x.resolveExperimental({ flag: ['tasks'] }), /--experimental must be a comma-separated list/);
pass('non-boolean values and malformed blocks are rejected');

// enable-list parsing
assert.deepEqual(x.parseExperimentalList('tasks, publish ,,tasks'), ['tasks', 'publish']);
assert.deepEqual(x.parseExperimentalList(''), []);
assert.deepEqual(x.parseExperimentalList(undefined), []);
pass('enable lists are trimmed and de-duplicated');

// disabled-command message and gate
assert.equal(x.disabledMessage('tasks', 'acme'), 'gojo task is experimental and disabled in this workspace (profile acme); enable for yourself: gojo settings set experimental.tasks true');
assert.equal(x.disabledMessage('publish'), 'gojo publish is experimental and disabled in this workspace; enable for yourself: gojo settings set experimental.publish true');
fails(() => x.requireExperimental(team, 'tasks', { profile: 'acme' }), /^gojo task is experimental and disabled in this workspace \(profile acme\)/);
assert.equal(x.requireExperimental(legacy, 'tasks'), true);
pass('disabled commands get the plan error text; enabled pass the gate');

// warn once
const lines = [];
const warner = x.createExperimentalWarner((text) => lines.push(text));
assert.equal(warner.warn('tasks'), true);
assert.equal(warner.warn('tasks'), false);
assert.equal(warner.warn('publish'), true);
assert.deepEqual(lines, [
  'experimental feature tasks is enabled; it is not part of the stable core',
  'experimental feature publish is enabled; it is not part of the stable core',
]);
assert.deepEqual(warner.warned(), ['tasks', 'publish']);
const other = x.createExperimentalWarner((text) => lines.push(text));
assert.equal(other.warn('tasks'), true, 'each warner has its own memory');
fails(() => warner.warn('nope'), /unknown experimental feature/);
assert.throws(() => x.createExperimentalWarner(), TypeError);
pass('warning helper prints once per feature per warner');

// `gojo settings set experimental.<key> <value>`
assert.deepEqual(x.parseExperimentalSetting('experimental.tasks', 'true'), { key: 'tasks', value: true });
assert.deepEqual(x.parseExperimentalSetting('experimental.orca', 'FALSE'), { key: 'orca', value: false });
assert.equal(x.parseExperimentalSetting('defaultProfile', 'x'), null);
fails(() => x.parseExperimentalSetting('experimental.nope', 'true'), /unknown experimental setting "nope"/);
fails(() => x.parseExperimentalSetting('experimental.tasks', 'maybe'), /experimental\.tasks must be true or false/);
pass('settings path is parsed and validated');
JS

# ---- schema: the new block is in domain.schema.json, booleans only ----------
node --input-type=module - "$SOURCE" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const source = process.argv[2];
const schema = JSON.parse(fs.readFileSync(path.join(source, 'domain.schema.json'), 'utf8'));
const { EXPERIMENTAL_KEYS } = await import(pathToFileURL(path.join(source, 'src', 'experimental.mjs')).href);
const block = schema.properties.experimental;
assert.ok(block, 'domain.schema.json declares experimental');
assert.equal(block.additionalProperties, false);
assert.deepEqual(Object.keys(block.properties), [...EXPERIMENTAL_KEYS]);
for (const [key, prop] of Object.entries(block.properties)) assert.equal(prop.type, 'boolean', key);
assert.equal(schema.additionalProperties, false, 'schema stays strict');
console.log('ok - domain.schema.json lists exactly the experimental keys, booleans only');
JS

# ---- workflows: no retry masking, release gate stays first ------------------
check_workflow() {
  local file=$1 label=$2
  [ -f "$file" ] || { echo "not ok - $label missing" >&2; return 1; }
  local forms=(
    '--retry'
    'continue-on-error'
    'nick-fields/retry'
    'nick-invision/retry'
    'retry-action'
    'retrying'
    'max_attempts'
    'max-attempts'
    'rerun'
    'attempt'
    '|| bash'
    '|| {'
    '|| (' 
    '|| true'
    '|| :'
  )
  local form
  for form in "${forms[@]}"; do
    if grep -nF -e "$form" "$file" | grep -v '^[0-9]*:[[:space:]]*#' >/dev/null; then
      echo "not ok - $label contains a retry or failure-masking form: $form" >&2
      grep -nF -e "$form" "$file" >&2
      return 1
    fi
  done
  if grep -nE '^[^#]*\b(for|while|until)\b[^#]*\bdo\b[^#]*run\.sh' "$file" >/dev/null; then
    echo "not ok - $label loops over the suite runner" >&2
    return 1
  fi
  local runs
  runs=$(grep -cE '^[[:space:]]*bash tests/run\.sh[[:space:]]*$' "$file" || true)
  if [ "$runs" -ne 1 ]; then
    echo "not ok - $label must invoke 'bash tests/run.sh' exactly once on its own line (found $runs)" >&2
    return 1
  fi
  if grep -nE 'run\.sh' "$file" | grep -vE ':[[:space:]]*bash tests/run\.sh[[:space:]]*$|:[[:space:]]*#' >/dev/null; then
    echo "not ok - $label references run.sh in a form other than a plain single run" >&2
    return 1
  fi
}

check_workflow "$SOURCE/.github/workflows/test.yml" test.yml
ok "test.yml runs the suites once with no retry"
check_workflow "$SOURCE/.github/workflows/publish.yml" publish.yml
ok "publish.yml runs the suites once with no retry"

# The release gate must still run before the npm existence check, and the
# suites (which only run for an unpublished version) after it.
node --input-type=module - "$SOURCE/.github/workflows/publish.yml" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n');
const at = (re, label) => {
  const i = lines.findIndex((line) => re.test(line) && !/^\s*#/.test(line));
  assert.ok(i >= 0, `publish.yml: ${label} not found`);
  return i;
};
const gate = at(/GOJO_RELEASE_GATE=1 bash tests\/release-version\.test\.sh/, 'release gate step');
const npmCheck = at(/npm view "\$PACKAGE@\$VERSION"/, 'npm existence check');
const suites = at(/^\s*bash tests\/run\.sh\s*$/, 'suite run');
const publish = at(/npm publish --provenance/, 'npm publish');
assert.ok(gate < npmCheck, 'release version gate must precede the npm existence check');
assert.ok(npmCheck < suites && suites < publish, 'suites run after the npm check and before publish');
// the gate step has no condition, so it cannot be skipped
const header = lines.slice(Math.max(0, gate - 3), gate).join('\n');
assert.ok(!/^\s*if:/m.test(header), 'release gate step must be unconditional');
const gateName = lines.findIndex((line) => /- name: Release version and packaged-tree gate/.test(line));
assert.ok(gateName >= 0 && gateName < gate && !/if:/.test(lines.slice(gateName, gate).join('\n')), 'release gate step must be unconditional');
// the suite step must still be conditional on an unpublished version
const suiteName = lines.findIndex((line) => /- name: Test suites/.test(line));
assert.ok(/if: steps\.version\.outputs\.published == 'false'/.test(lines.slice(suiteName, suites).join('\n')), 'suites run only for an unpublished version');
JS
ok "release-version gate precedes the npm check and the suites"

# ---- the retry check itself must catch each known form ----------------------
mkdir -p "$R/neg"
retry_forms=(
  'bash tests/run.sh || bash tests/run.sh'
  'bash tests/run.sh || { echo retry; bash tests/run.sh; }'
  'for attempt in 1 2 3; do bash tests/run.sh && break; done'
  'bash tests/run.sh || true'
  'curl --retry 3 https://example.invalid'
)
i=0
for form in "${retry_forms[@]}"; do
  i=$((i + 1))
  printf 'jobs:\n  x:\n    steps:\n      - run: |\n          %s\n' "$form" > "$R/neg/$i.yml"
  if ( check_workflow "$R/neg/$i.yml" negative ) >/dev/null 2>&1; then
    echo "not ok - retry form accepted: $form" >&2
    exit 1
  fi
done
printf 'jobs:\n  x:\n    continue-on-error: true\n    steps:\n      - run: |\n          bash tests/run.sh\n' > "$R/neg/coe.yml"
if ( check_workflow "$R/neg/coe.yml" negative ) >/dev/null 2>&1; then
  echo "not ok - continue-on-error accepted" >&2
  exit 1
fi
printf 'jobs:\n  x:\n    steps:\n      - run: |\n          bash tests/run.sh\n' > "$R/neg/good.yml"
( check_workflow "$R/neg/good.yml" positive ) || { echo "not ok - a single plain run was rejected" >&2; exit 1; }
ok "workflow check rejects every known retry form and accepts a single plain run"

echo "experimental: all checks passed"
