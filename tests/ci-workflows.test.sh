#!/bin/bash
# CI workflow policy: a failing suite is never retried or masked, and the
# release-version gate runs before the npm check and the suites.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-ci-workflows.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-ci-workflows.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT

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

# ---- live-provider and paid workflows are manual-only and protected ---------
manual_only() {
  local file=$1 env=$2
  node --input-type=module - "$file" "$env" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [file, env] = process.argv.slice(2);
const text = fs.readFileSync(file, 'utf8');
const lines = text.split('\n').filter((line) => !/^\s*#/.test(line));
const start = lines.findIndex((line) => /^on:\s*$/.test(line));
assert.ok(start >= 0, `${file}: no on: block`);
const end = lines.findIndex((line, i) => i > start && /^\S/.test(line));
const triggers = lines.slice(start + 1, end).filter((line) => /^  \S/.test(line)).map((line) => line.trim().replace(/:.*$/, ''));
assert.deepEqual(triggers, ['workflow_dispatch'], `${file}: must trigger only on workflow_dispatch, got ${triggers}`);
assert.match(text, new RegExp(`^\\s+environment: ${env}\\s*$`, 'm'), `${file}: jobs must run in the protected ${env} environment`);
assert.match(text, /^permissions:\n  contents: read\s*$/m, `${file}: token must be read-only`);
assert.doesNotMatch(text, /pull_request_target|workflow_run/, `${file}: no privileged cross-trigger`);
JS
}
manual_only "$SOURCE/.github/workflows/provider-smoke.yml" provider-smoke
manual_only "$SOURCE/.github/workflows/plugin-evals.yml" plugin-evals
grep -q 'GOJO_SMOKE_CONFIRM: mutate-sandbox' "$SOURCE/.github/workflows/provider-smoke.yml" \
  && grep -q 'bash scripts/provider-smoke.sh' "$SOURCE/.github/workflows/provider-smoke.yml" \
  || { echo "not ok - provider-smoke.yml does not confirm and run the smoke script" >&2; exit 1; }
! grep -nE 'git config[^#]*(PAT|TOKEN)' "$SOURCE/.github/workflows/provider-smoke.yml" \
  || { echo "not ok - provider-smoke.yml puts a credential on a git command line" >&2; exit 1; }
printf 'on:\n  workflow_dispatch:\n  push:\npermissions:\n  contents: read\njobs:\n  x:\n    environment: provider-smoke\n' > "$R/neg/push.yml"
if ( manual_only "$R/neg/push.yml" provider-smoke ) >/dev/null 2>&1; then echo "not ok - a push trigger was accepted" >&2; exit 1; fi
ok "provider-smoke and plugin-evals run only by manual dispatch in protected environments"

# The smoke script parses, and refuses to touch a provider without explicit confirmation.
bash -n "$SOURCE/scripts/provider-smoke.sh"
smoke() { env -i PATH="$PATH" HOME="$R/home" TMPDIR="$R/tmp" "$@" bash "$SOURCE/scripts/provider-smoke.sh"; }
mkdir -p "$R/tmp" "$R/home"
if smoke GOJO_SMOKE_PROVIDER=github GOJO_SMOKE_REPO=https://github.com/example/sandbox.git > "$R/smoke.out" 2>&1; then
  echo "not ok - provider smoke ran without GOJO_SMOKE_CONFIRM" >&2; exit 1
fi
grep -q 'refusing to run: set GOJO_SMOKE_CONFIRM=mutate-sandbox' "$R/smoke.out" || { cat "$R/smoke.out" >&2; exit 1; }
if smoke GOJO_SMOKE_CONFIRM=mutate-sandbox GOJO_SMOKE_PROVIDER=gitlab GOJO_SMOKE_REPO=x > "$R/smoke2.out" 2>&1; then
  echo "not ok - provider smoke accepted an unknown provider" >&2; exit 1
fi
grep -q 'GOJO_SMOKE_PROVIDER must be github or azure-devops' "$R/smoke2.out" || { cat "$R/smoke2.out" >&2; exit 1; }
if smoke GOJO_SMOKE_CONFIRM=mutate-sandbox GOJO_SMOKE_PROVIDER=github GOJO_SMOKE_REPO=x GOJO_SMOKE_RUN_ID='a;b' > "$R/smoke3.out" 2>&1; then
  echo "not ok - provider smoke accepted an unsafe run id" >&2; exit 1
fi
[ -z "$(ls -A "$R/tmp")" ] || { echo "not ok - a refused smoke run created files" >&2; exit 1; }
ok "provider-smoke.sh refuses without confirmation, with an unknown provider or unsafe run id, and writes nothing"

# ---- model-backed plugin evals: capped, mocked, least-privilege, never on PR CI ----
cat > "$R/eval-policy.mjs" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
// Every `claude plugin eval` invocation in a workflow file must satisfy the same policy, however it is wrapped.
export function evalInvocations(text) {
  const joined = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').replace(/\\\n\s*/g, ' ');
  return joined.split('\n').filter((l) => /\bclaude plugin eval\b/.test(l)).map((l) => l.replace(/\s+/g, ' ').trim());
}
const flagValues = (command, flag) => {
  const words = command.split(' ');
  const at = words.indexOf(flag);
  if (at < 0) return null;
  const out = [];
  for (let i = at + 1; i < words.length && !words[i].startsWith('--'); i++) out.push(words[i].replace(/^"|"$/g, ''));
  return out;
};
export function checkInvocation(command, label) {
  assert.match(command, /^claude plugin eval \S*plugins\/gojo\b/, `${label}: evals the gojo plugin only`);
  assert.doesNotMatch(command, /--allow-real-servers/, `${label}: real MCP servers must never start`);
  assert.doesNotMatch(command, /--publish-report/, `${label}: reports are never published to claude.ai`);
  assert.doesNotMatch(command, /--mocks off/, `${label}: mocks stay on`);
  assert.deepEqual(flagValues(command, '--mocks'), ['record'], `${label}: --mocks record`);
  assert.deepEqual(flagValues(command, '--no-publish'), [], `${label}: --no-publish`);
  assert.deepEqual(flagValues(command, '--trust-plugin'), [], `${label}: --trust-plugin is explicit, the plugin is our own`);
  assert.deepEqual(flagValues(command, '--runs'), ['1'], `${label}: one run per case`);
  assert.deepEqual(flagValues(command, '--threshold'), ['1.0'], `${label}: a failing case fails the job`);
  assert.deepEqual(flagValues(command, '--ablation'), ['none'], `${label}: no baseline arm doubles the cost`);
  const cap = flagValues(command, '--max-cost-usd');
  assert.ok(cap && cap.length === 1 && /^\d+(\.\d+)?$/.test(cap[0]) && Number(cap[0]) > 0 && Number(cap[0]) <= 5, `${label}: a fixed --max-cost-usd of at most 5, got ${cap}`);
  assert.doesNotMatch(command, /--max-cost-usd[ =]\S*\$\{\{/, `${label}: the cap is not caller-controlled`);
  const allow = flagValues(command, '--allow-tools') || [];
  for (const grant of allow) assert.match(grant, /^(Bash|Write|Edit)(\([^)]*\))?$/, `${label}: grant ${grant} is outside Bash/Write/Edit`);
  assert.ok(!allow.some((g) => /^(WebFetch|WebSearch|PowerShell|Agent|mcp__)/.test(g)), `${label}: no network, agent or MCP grants`);
  const off = flagValues(command, '--disallow-tools') || [];
  for (const tool of ['WebFetch', 'WebSearch', 'Agent']) assert.ok(off.includes(tool) || !allow.length, `${label}: --disallow-tools must keep ${tool} off when shell tools are granted`);
  assert.doesNotMatch(command, /--(model|judge-model)\s+\$\{\{\s*(inputs|github\.event)/, `${label}: models are not caller-controlled`);
}
if (process.argv[2]) {
  const [file, expect] = process.argv.slice(2);
  const calls = evalInvocations(fs.readFileSync(file, 'utf8'));
  if (expect === 'some') assert.ok(calls.length >= 1, `${file}: no eval invocation`);
  if (expect === 'none') assert.equal(calls.length, 0, `${file}: must not run model evals`);
  for (const [i, call] of calls.entries()) checkInvocation(call, `${file}#${i + 1}`);
}
JS
node "$R/eval-policy.mjs" "$SOURCE/.github/workflows/plugin-evals.yml" some
node "$R/eval-policy.mjs" "$SOURCE/.github/workflows/test.yml" none
node "$R/eval-policy.mjs" "$SOURCE/.github/workflows/provider-smoke.yml" none
node "$R/eval-policy.mjs" "$SOURCE/.github/workflows/publish.yml" any
ok "every claude plugin eval invocation is mocked, capped, single-run, non-publishing and limited to Bash/Write/Edit grants"

node --input-type=module - "$SOURCE" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const root = process.argv[2];
const read = (f) => fs.readFileSync(`${root}/.github/workflows/${f}`, 'utf8');
const strip = (t) => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
// the API key reaches exactly the eval step: never the job env, never the ordinary suites
const evals = strip(read('plugin-evals.yml'));
assert.equal(evals.split('\n').filter((l) => /ANTHROPIC_API_KEY/.test(l)).length, 1, 'plugin-evals.yml: ANTHROPIC_API_KEY is set on exactly one line, in the eval step');
const step = /- name: Run capped plugin evals[\s\S]*?(?=\n      - name:|\n*$)/.exec(evals)?.[0] || '';
assert.match(step, /env:\n\s+ANTHROPIC_API_KEY: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/, 'the key is scoped to the eval step');
assert.doesNotMatch(evals.split(/\n  eval:/)[0], /ANTHROPIC_API_KEY/, 'not workflow-level');
assert.doesNotMatch(evals.split(/\n    steps:/)[0], /ANTHROPIC_API_KEY/, 'not job-level');
for (const f of ['test.yml', 'publish.yml', 'provider-smoke.yml']) assert.doesNotMatch(strip(read(f)), /ANTHROPIC_API_KEY|plugin eval|max-cost-usd/, `${f}: no model credential or paid eval`);
// results are uploaded privately: artifacts only, nothing published or posted
assert.doesNotMatch(evals, /--publish-report|--allow-real-servers|gh (pr|issue) |gh release|git push|npm publish|pull-requests:\s*write|contents:\s*write|id-token:\s*write/, 'plugin-evals.yml: no publish, push, comment or write permission');
assert.match(evals, /uses: actions\/upload-artifact@v4[\s\S]*?retention-days: \d+/, 'results are uploaded as bounded-retention artifacts');
assert.match(evals, /^concurrency:\n\s+group: plugin-evals\n\s+cancel-in-progress: false/m, 'one eval run at a time, never cancelled mid-spend');
assert.match(evals, /max-parallel: 1/, 'models run one after another');
assert.match(evals, /node scripts\/build-plugin\.mjs --check[\s\S]*?claude plugin validate \S+ --strict/, 'the plugin is validated strictly before any paid step');
// Claude Code is pinned once wherever a workflow installs it (none in publish.yml, which runs no paid eval)
const versions = ['test.yml', 'publish.yml', 'plugin-evals.yml'].map((f) => [...read(f).matchAll(/@anthropic-ai\/claude-code@(\S+)/g)].map((m) => m[1])).flat();
assert.ok(versions.length >= 2 && versions.every((v) => /^\d+\.\d+\.\d+$/.test(v)), `Claude Code is pinned to an exact version everywhere: ${versions}`);
assert.equal(new Set(versions).size, 1, `one pinned Claude Code version across workflows: ${versions}`);
// plain PR CI: strict validation on every PR, nothing paid
const test = strip(read('test.yml'));
assert.match(test, /^on:[\s\S]*?pull_request/m, 'test.yml runs on pull requests');
assert.match(test, /claude plugin validate plugins\/gojo --strict/);
assert.match(test, /claude plugin validate \.claude-plugin\/marketplace\.json --strict/);
assert.doesNotMatch(test, /--scaffold|--allow-tools/, 'PR CI never runs eval scaffolds or shell grants');
// publish.yml runs no paid eval: releases depend on the free gates and suites only
const publish = strip(read('publish.yml'));
assert.doesNotMatch(publish, /claude plugin eval|ANTHROPIC_API_KEY|--max-cost-usd|@anthropic-ai\/claude-code/, 'publish.yml: no paid model eval');
JS
ok "the model key reaches only the eval step; PR CI is strict-validate-only; Claude Code is pinned once; evals are validated before they spend"

# the policy itself must reject each unsafe variant
EV="$R/evneg"; mkdir -p "$EV"
good='claude plugin eval ./plugins/gojo --trust-plugin --scaffold --ablation none --runs 1 --no-publish --threshold 1.0 --max-cost-usd 2 --allow-tools Bash Write Edit --disallow-tools Agent TaskStop WebFetch WebSearch --mocks record'
printf 'jobs:\n  e:\n    steps:\n      - run: |\n          %s\n' "$good" > "$EV/good.yml"
node "$R/eval-policy.mjs" "$EV/good.yml" some || { echo "not ok - the policy rejected a good invocation" >&2; exit 1; }
neg() { # neg LABEL 'sed-expression on the good command'
  printf 'jobs:\n  e:\n    steps:\n      - run: |\n          %s\n' "$(printf '%s' "$good" | sed -E "$2")" > "$EV/$1.yml"
  if node "$R/eval-policy.mjs" "$EV/$1.yml" some > /dev/null 2>&1; then echo "not ok - an unsafe eval was accepted: $1" >&2; exit 1; fi
}
neg real-servers 's/$/ --allow-real-servers/'
neg publish-report 's/$/ --publish-report/'
neg mocks-off 's/--mocks record/--mocks off/'
neg no-mocks 's/ --mocks record//'
neg no-cap 's/ --max-cost-usd 2//'
neg huge-cap 's/--max-cost-usd 2/--max-cost-usd 500/'
neg caller-cap 's/--max-cost-usd 2/--max-cost-usd ${{ inputs.cap }}/'
neg three-runs 's/--runs 1/--runs 3/'
neg no-threshold 's/ --threshold 1.0//'
neg soft-threshold 's/--threshold 1.0/--threshold 0.2/'
neg baseline-arm 's/--ablation none/--ablation with-without/'
neg publishes 's/ --no-publish//'
neg webfetch-grant 's/--allow-tools Bash Write Edit/--allow-tools Bash Write Edit WebFetch/'
neg mcp-grant 's/--allow-tools Bash Write Edit/--allow-tools Bash mcp__plugin_x__y/'
neg agent-grant 's/--allow-tools Bash Write Edit/--allow-tools Bash Agent/'
neg shell-without-denylist 's/ --disallow-tools Agent TaskStop WebFetch WebSearch//'
neg other-plugin 's#\./plugins/gojo#./plugins/other#'
neg model-from-input 's/$/ --model ${{ inputs.model }}/'
printf 'jobs:\n  e:\n    steps:\n      - run: claude plugin eval ./plugins/gojo\n' > "$EV/test-with-eval.yml"
if node "$R/eval-policy.mjs" "$EV/test-with-eval.yml" none > /dev/null 2>&1; then echo "not ok - an eval in a none-workflow was accepted" >&2; exit 1; fi
ok "the eval policy rejects real servers, report publishing, unmocked runs, a missing or huge or caller-set cap, soft thresholds, network/MCP/agent grants and an unscoped shell grant"

# ---- every suite file is registered in the runner --------------------------
# A suite the runner never executes does not count (new-resume, strict and
# doctor-offline once sat unregistered for several releases).
registered=$(sed -n 's/^SUITES=(\(.*\))$/\1/p' "$SOURCE/tests/run.sh")
[ -n "$registered" ] || { echo "not ok - tests/run.sh has no SUITES=(...) line" >&2; exit 1; }
for file in "$SOURCE"/tests/*.test.sh; do
  suite=$(basename "$file" .test.sh)
  case " $registered " in *" $suite "*) ;; *) echo "not ok - tests/$suite.test.sh is not registered in tests/run.sh SUITES" >&2; exit 1 ;; esac
done
for suite in $registered; do
  [ -f "$SOURCE/tests/$suite.test.sh" ] || { echo "not ok - tests/run.sh registers missing suite $suite" >&2; exit 1; }
done
ok "every tests/*.test.sh suite is registered in tests/run.sh and every registered suite exists"

echo "ci-workflows: all checks passed"
