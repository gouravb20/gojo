#!/bin/bash
# CI workflow policy: a failing suite is never retried or masked, and the
# release-version gate runs before the npm check and the suites.
set -euo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-ci-workflows.XXXXXX")
trap 'rm -rf "$R"' EXIT

ok() { echo "ok - $1"; }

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

echo "ci-workflows: all checks passed"
