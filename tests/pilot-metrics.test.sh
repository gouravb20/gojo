#!/bin/bash
# gojo metrics: local pilot aggregates over task records and the guard-block
# counter, plus the additive task status lifecycle in gojo status. Everything
# is local: the records are fake, remotes are local git directories and the
# gh/az stubs turn any provider call into a loud suite failure.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-metrics.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-metrics.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT # KEEP=1 for debugging
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/shop"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export CALLS="$R/tool-calls" PATH="$R/bin:$PATH"
unset GOJO_PROFILE GOJO_CONFIG_HOME
: > "$CALLS"
# Any provider call fails the suite: the stubs log the invocation and exit 127.
cat > "$R/bin/gh" <<'STUB'
#!/bin/sh
printf 'gh %s\n' "$*" >> "${CALLS:?}"
exit 127
STUB
cat > "$R/bin/az" <<'STUB'
#!/bin/sh
printf 'az %s\n' "$*" >> "${CALLS:?}"
exit 127
STUB
chmod +x "$R/bin/gh" "$R/bin/az"
G() { node "$B/gojo.mjs" "$@"; }
H() { printf '%s' "$2" | G hook pre-tool-use; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
no_provider_calls() { [[ ! -s "$CALLS" ]] && ok "$1" || { cat "$CALLS"; fail "$1"; }; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

python3 -I - "$WS" "$SOURCE" <<'PY'
import json, sys
ws, source = sys.argv[1], sys.argv[2]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/canaryref', 'repo': 'git@github.com:acme/canaryref.git'},
], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve',
           'context_root': '.gojo/context/active', 'development_branch_priority': ['main'],
           'master_first_patterns': [], 'master_branch_priority': ['main']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$WS" init -qb main
TASKS="$WS/.gojo/context/tasks"; mkdir -p "$TASKS"; export TASKS
# One unparseable secret canary in the credentials store: metrics must never print it.
printf '{"gateway":{"token":"secrets-store-canary-token"}}' > "$GOJO_SECRETS_FILE"

# A fake record with fully controlled fields. Extra keys merge in last, so each
# test shapes exactly the history it needs; ids and paths carry canary strings
# so any leak into metrics or status output is caught.
mkrecord() { # mkrecord ID STATUS CREATED UPDATED [EXTRA_JSON]
  node -e '
    const fs = require("node:fs");
    const [id, status, created, updated, extra] = process.argv.slice(1);
    const record = {
      schema: 1, id, slug: id, branch: id, title: `${id} secret-title-canary`,
      workItem: { provider: "github", url: "https://github.com/acme/canaryref/issues/77" },
      created, updated, status: status === "-" ? undefined : status,
      repos: [{ ref: "shop/canaryref", path: "repos/shop/canaryref", base: "refs/remotes/origin/main",
        baseRef: "origin/main", baseCommit: null }],
      mergeOrder: ["shop/canaryref"],
      ...(extra ? JSON.parse(extra) : {}),
    };
    fs.writeFileSync(`${process.env.TASKS}/${id}.json`, JSON.stringify(record, null, 2));
  ' "$@"
}

# 1. metrics and the status lifecycle read only local state
: > "$CALLS"
G metrics --json > "$R/m-empty.json" 2> "$R/m-empty.err" || { cat "$R/m-empty.err"; fail 'metrics --json on an empty workspace'; }
G metrics > "$R/m-empty.txt" 2> "$R/m-empty-2.err" || { cat "$R/m-empty-2.err"; fail 'metrics text on an empty workspace'; }
G metrics --since 2026-11-01 --json > "$R/m-since.json" 2> "$R/m-since.err" || { cat "$R/m-since.err"; fail 'metrics --since'; }
G status --json > "$R/st-empty.json" 2> "$R/st-empty.err" || { cat "$R/st-empty.err"; fail 'status --json'; }
no_provider_calls 'metrics and status make no provider calls (--json, text, --since)'

# 2. an empty workspace reports nulls and zero coverage, never a fake zero
node - "$R/m-empty.json" <<'JS' && ok 'no records means null medians with zero counts, not fabricated zeros' || { cat "$R/m-empty.json"; fail 'empty metrics'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.schema, 1); assert.equal(j.since, null); assert.equal(j.tasks.total, 0);
assert.deepEqual(j.tasks.byLifecycle, { active: 0, 'partially-published': 0, 'in-review': 0, 'partially-cleaned': 0, merged: 0 });
// Ratios with no denominator are null (unknown), never 0 (which would read as a measured 0%).
assert.equal(j.tasks.crossRepoShare, null); assert.equal(j.apply.failureRate, null);
assert.equal(j.apply.tasksRepeated, 0); assert.equal(j.apply.repeatApplyRate, null);
assert.equal(j.apply.resumed, undefined); assert.equal(j.apply.resumeRate, undefined);
assert.equal(j.pullRequests.createAttempts, null);
assert.equal(j.pullRequests.createSuccessRate, null); assert.equal(j.cleanup.completion, null);
// Timing medians without data are null, with the coverage said out loud.
assert.deepEqual(j.timing.startToFirstPr, { medianHours: null, count: 0, missing: 0 });
assert.deepEqual(j.timing.startToProviderMerge, { medianHours: null, count: 0, missing: 0 });
assert.deepEqual(j.guard.byCategory, { 'main-clone-write': 0, 'main-clone-git': 0, 'main-clone-remove': 0, credentials: 0, 'env-export': 0, destructive: 0, 'guard-failure': 0, other: 0 });
assert.equal(j.guard.blocks, 0);
JS

# 3. --since accepts only a real YYYY-MM-DD calendar date
for bad in not-a-date 2026-13-01 2026-02-30 2026-12-1 20261201; do
  G metrics --since "$bad" > "$R/bad.out" 2> "$R/bad.err" && fail "invalid --since '$bad' was accepted" || true
  [[ ! -s "$R/bad.out" ]] && grep -Eq 'YYYY-MM-DD' "$R/bad.err" \
    || { cat "$R/bad.err"; fail "invalid --since '$bad' diagnostics"; }
done
ok 'malformed --since values are rejected naming the YYYY-MM-DD format, printing no metrics'

# 4. identifiers never reach metrics output: only counts and ratios come out
mkrecord ACME-LEAK-1 active "2026-12-01T00:00:00Z" "2026-12-01T01:00:00Z"
mkrecord ACME-LEAK-2 merged "2026-12-01T00:00:00Z" "2026-12-02T00:00:00Z" \
  '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"cleanedAt":"2026-12-02T09:00:00Z","finish":{"pushedAt":"2026-12-01T02:00:00Z","prCreatedAt":"2026-12-01T03:00:00Z","mergedAt":"2026-12-01T05:00:00Z"},"pr":{"number":21,"url":"https://github.com/acme/canaryref/pull/21","state":"MERGED","mergedAt":"2026-12-01T05:00:00Z"}}]}'
: > "$CALLS"
G metrics --json > "$R/m-full.json" 2> "$R/m-full.err" || { cat "$R/m-full.err"; fail 'metrics with records'; }
G metrics > "$R/m-full.txt" 2> "$R/m-full-2.err" || { cat "$R/m-full-2.err"; fail 'metrics text with records'; }
no_provider_calls 'metrics with records still makes no provider calls'
for out in "$R/m-full.json" "$R/m-full.txt"; do
  for canary in 'ACME-LEAK' 'secret-title-canary' 'canaryref' 'github.com' 'issues/77' 'secrets-store-canary-token' 'origin/main' 'dev.azure.com'; do
    ! grep -q "$canary" "$out" || { cat "$out"; fail "identifier or secret '$canary' leaked into $out"; }
  done
done
ok 'no task id, title, repository, branch, URL or secret appears in metrics output'
rm -f "$TASKS/ACME-LEAK-1.json" "$TASKS/ACME-LEAK-2.json"

# 5. aggregate math over records with fully known histories
mkrecord AGG-A merged "2026-12-01T00:00:00Z" "2026-12-02T00:00:00Z" '{
  "activity": { "applyAttempts": 2, "applyFailures": 1, "repeatApplies": 1, "prCreateAttempts": 3, "prCreateSuccesses": 2 },
  "repos": [
    { "ref": "shop/canaryref", "path": "repos/shop/canaryref", "baseRef": "origin/main", "baseCommit": null,
      "cleanedAt": "2026-12-01T08:00:00Z",
      "finish": { "pushedAt": "2026-12-01T01:00:00Z", "prCreatedAt": "2026-12-01T02:00:00Z" },
      "pr": { "number": 11, "url": "https://github.com/acme/canaryref/pull/11", "state": "MERGED", "mergedAt": "2026-12-01T05:00:00Z" } },
    { "ref": "shop/secondref", "path": "repos/shop/secondref", "baseRef": "origin/main", "baseCommit": null,
      "cleanedAt": "2026-12-01T08:00:00Z",
      "finish": { "pushedAt": "2026-12-01T03:00:00Z", "prCreatedAt": "2026-12-01T04:00:00Z" },
      "pr": { "number": 12, "url": "https://github.com/acme/secondref/pull/12", "state": "MERGED", "mergedAt": "2026-12-01T07:00:00Z" } } ] }'
mkrecord AGG-B active "2026-12-01T10:00:00Z" "2026-12-01T12:30:00Z" '{
  "repos": [ { "ref": "shop/canaryref", "path": "repos/shop/canaryref", "baseRef": "origin/main", "baseCommit": null,
    "finish": { "pushedAt": "2026-12-01T11:00:00Z", "prCreatedAt": "2026-12-01T12:00:00Z" } } ] }'
mkrecord AGG-C active "2026-12-01T20:00:00Z" "2026-12-01T20:30:00Z"
mkrecord AGG-D active "2026-12-02T00:00:00Z" "2026-12-02T01:30:00Z" '{
  "repos": [ { "ref": "shop/canaryref", "path": "repos/shop/canaryref", "baseRef": "origin/main", "baseCommit": null,
    "finish": { "pushedAt": "2026-12-02T01:00:00Z" } } ] }'
G metrics --json > "$R/agg.json" 2> "$R/agg.err" || { cat "$R/agg.err"; fail 'aggregate metrics'; }
node - "$R/agg.json" <<'JS' && ok 'aggregates add up: lifecycle counts, shares, rates, medians and coverage' || { cat "$R/agg.json"; fail 'aggregate math'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
// A: merged two-repo task, first PR at 2h, provider merge at 7h. B: in review, first PR at 2h.
// C: untouched. D: one push, no PR.
assert.deepEqual(j.tasks.byLifecycle, { active: 1, 'partially-published': 1, 'in-review': 1, 'partially-cleaned': 0, merged: 1 });
assert.equal(j.tasks.total, 4); assert.equal(j.tasks.crossRepo, 1); assert.equal(j.tasks.crossRepoShare, 0.25);
assert.deepEqual(j.repositories, { total: 5, published: 4, withPr: 3, merged: 2, cleaned: 2 });
assert.deepEqual(j.apply, { attempts: 2, failures: 1, failureRate: 0.5, tasksWithAttempts: 1, tasksWithoutCounters: 3, tasksRepeated: 1, repeatApplyRate: 1 });
assert.deepEqual(j.pullRequests, { created: 3, createAttempts: 3, createSuccesses: 2, createSuccessRate: 0.667, tasksWithCounters: 1, tasksWithoutCounters: 3 });
assert.deepEqual(j.cleanup, { mergedRepositories: 2, cleanedRepositories: 2, completion: 1, tasksFullyCleaned: 1 });
// Only A and B record a first PR (both 2h); only A records a provider merge (7h).
assert.deepEqual(j.timing.startToFirstPr, { medianHours: 2, count: 2, missing: 2 });
assert.deepEqual(j.timing.startToProviderMerge, { medianHours: 7, count: 1, missing: 3 });
assert.equal(j.guard.blocks, 0);
JS
G metrics > "$R/agg.txt" 2>&1 || { cat "$R/agg.txt"; fail 'aggregate metrics text'; }
grep -q 'guard blocks: 0' "$R/agg.txt" && grep -q '2 h median' "$R/agg.txt" \
  && grep -q 'repeated mutating applies in 1 of 1 task(s) (100%)' "$R/agg.txt" && ! grep -Eiq 'resum(e|ed|eRate)|interrupted recovery' "$R/agg.txt" \
  && ok 'the text report truthfully labels repeated mutating applies, medians, coverage and guard totals' || { cat "$R/agg.txt"; fail 'text report'; }

# 6. --since keeps tasks created on or after the date; undated records are excluded and counted
mkrecord AGG-U active "undated" "undated"
G metrics --since 2026-12-02 --json > "$R/since.json" 2> "$R/since.err" || { cat "$R/since.err"; fail 'metrics --since 2026-12-02'; }
node - "$R/since.json" <<'JS' && ok 'a --since boundary date includes that day, drops older tasks and counts undated records' || { cat "$R/since.json"; fail 'since filtering'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.since, '2026-12-02');
// D was created exactly at the boundary midnight; A, B, C are older; U has no usable date.
assert.equal(j.tasks.total, 1); assert.equal(j.tasks.excludedUndated, 1);
assert.deepEqual(j.tasks.byLifecycle, { active: 0, 'partially-published': 1, 'in-review': 0, 'partially-cleaned': 0, merged: 0 });
assert.deepEqual(j.timing.startToFirstPr, { medianHours: null, count: 0, missing: 1 });
JS
G metrics --json > "$R/nosince.json" 2>&1 || { cat "$R/nosince.json"; fail 'metrics without --since'; }
node - "$R/nosince.json" <<'JS' && ok 'without --since every readable record counts, including the undated one' || { cat "$R/nosince.json"; fail 'no-since totals'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.tasks.total, 5); assert.equal(j.tasks.excludedUndated, 0); assert.equal(j.tasks.unreadableRecords, 0);
JS
printf '{not json' > "$TASKS/broken.json"
G metrics --json > "$R/invalid.json" 2>&1 || { cat "$R/invalid.json"; fail 'metrics with an unreadable record'; }
node - "$R/invalid.json" <<'JS' && ok 'an unreadable record is counted, never aggregated' || { cat "$R/invalid.json"; fail 'unreadable record'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.tasks.unreadableRecords, 1); assert.equal(j.tasks.total, 5);
JS
rm -f "$TASKS/broken.json" "$TASKS/AGG-U.json"
# Modern repeatApplies includes ordinary review fixes. Legacy activity.resumes
# remains readable, but neither output calls these interrupted-run recoveries.
rm -f "$TASKS"/AGG-*.json
mkrecord RES-1 active "2026-12-01T00:00:00Z" "2026-12-01T01:00:00Z" '{"activity":{"applyAttempts":3,"applyFailures":2,"resumes":0}}'
mkrecord RES-2 active "2026-12-01T00:00:00Z" "2026-12-01T02:00:00Z" '{"activity":{"applyAttempts":1,"applyFailures":0,"resumes":2}}'
mkrecord REPEAT-3 active "2026-12-01T00:00:00Z" "2026-12-01T03:00:00Z" '{"activity":{"applyAttempts":2,"applyFailures":0,"repeatApplies":1}}'
G metrics --json > "$R/res.json" 2> "$R/res.err" || { cat "$R/res.err"; fail 'repeated apply metrics'; }
G metrics > "$R/res.txt" 2> "$R/res-text.err" || { cat "$R/res-text.err"; fail 'repeated apply metrics text'; }
node - "$R/res.json" <<'JS' && ok 'ordinary repeatApplies and legacy resumes count as repeated applies without resume-rate wording' || { cat "$R/res.json"; fail 'repeated apply rule'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(j.apply, { attempts: 6, failures: 2, failureRate: 0.333, tasksWithAttempts: 3, tasksWithoutCounters: 0, tasksRepeated: 2, repeatApplyRate: 0.667 });
assert.equal(j.apply.resumed, undefined);
assert.equal(j.apply.resumeRate, undefined);
JS
grep -q 'repeated mutating applies in 2 of 3 task(s) (66.7%)' "$R/res.txt" && ! grep -Eiq 'resum(e|ed)|interrupted recovery' "$R/res.txt" \
  && ok 'text metrics describe ordinary and legacy repeated applies truthfully' || { cat "$R/res.txt"; fail 'repeated apply text'; }
rm -f "$TASKS"/RES-*.json "$TASKS"/REPEAT-*.json

# 7. the guard-block counter: real denials, real categories, real bounds
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
git -C "$SEED" clone -q "$SEED" "$WS/repos/shop/canaryref"
MAIN="$WS/repos/shop/canaryref"
deny_of() { node -e 'const t=require("fs").readFileSync(0,"utf8");if(!t.trim())process.exit(1);const j=JSON.parse(t);process.exit(j.hookSpecificOutput&&j.hookSpecificOutput.permissionDecision==="deny"?0:1)'; }
PTU() { printf '%s' "$1" | G hook pre-tool-use; }
# An allowed call counts nothing.
PTU '{"tool_name":"Bash","cwd":"'$MAIN'","tool_input":{"command":"git status --porcelain"}}' > "$R/allow.json" 2>/dev/null
! deny_of < "$R/allow.json" && G metrics --json | node -e 'process.exit(JSON.parse(require("fs").readFileSync(0,"utf8")).guard.blocks===0?0:1)' \
  && ok 'an allowed call in a main clone writes no guard block' || fail 'allowed call counted'
# Five denials, one per category; commands and paths carry canaries so any leak into the counter is caught.
PTU '{"tool_name":"Write","cwd":"'$MAIN'","tool_input":{"file_path":"'$MAIN'/pwn-canary-path.js"}}' | deny_of || fail 'write deny'
PTU '{"tool_name":"Bash","cwd":"'$MAIN'","tool_input":{"command":"git push origin pwn-canary-branch"}}' | deny_of || fail 'git deny'
PTU '{"tool_name":"Bash","cwd":"'$MAIN'","tool_input":{"command":"rm -rf '$WS'/repos"}}' | deny_of || fail 'remove deny'
PTU '{"tool_name":"Read","cwd":"'$MAIN'","tool_input":{"file_path":"'$GOJO_SECRETS_FILE'"}}' | deny_of || fail 'secrets deny'
PTU '{"tool_name":"Bash","cwd":"'$MAIN'","tool_input":{"command":"gojo env --export"}}' | deny_of || fail 'env deny'
COUNTER=$(ls "$GOJO_STATE_DIR/guard-blocks/"*.jsonl 2>/dev/null | head -1)
[[ -n "$COUNTER" ]] || fail 'no guard-block counter file was written'
node -e 'const s=require("fs").statSync(process.argv[1]);process.exit((s.mode & 0o077) === 0 ? 0 : 1)' "$COUNTER" \
  && ok 'the counter file is private to its owner (no group or other access bits)' || fail 'counter permissions'
node - "$COUNTER" <<'JS' && ok 'denials are counted per category, storing only time, tool and category' || { cat "$COUNTER"; fail 'counter contents'; }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const lines = fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean);
assert.equal(lines.length, 5, `expected 5 blocks, got ${lines.length}`);
const entries = lines.map((l) => JSON.parse(l));
for (const e of entries) assert.deepEqual(Object.keys(e).sort(), ['at', 'category', 'tool']);
assert.equal(Number.isFinite(Date.parse(entries[0].at)), true);
assert.deepEqual(entries.map((e) => e.category).sort(),
  ['credentials', 'env-export', 'main-clone-git', 'main-clone-remove', 'main-clone-write']);
JS
for canary in 'pwn-canary' 'read-only' 'canaryref' 'not allowed' 'push origin' "$MAIN" "$GOJO_SECRETS_FILE"; do
  ! grep -q "$canary" "$COUNTER" || { cat "$COUNTER"; fail "raw command, path or reason '$canary' leaked into the counter"; }
done
ok 'the counter holds no raw command, path or denial reason'
G metrics --json > "$R/guard.json" 2> "$R/guard.err" || { cat "$R/guard.err"; fail 'metrics after guard blocks'; }
node - "$R/guard.json" <<'JS' && ok 'metrics reports the guard blocks by category' || { cat "$R/guard.json"; fail 'guard metrics'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.guard.blocks, 5);
assert.deepEqual(j.guard.byCategory, { 'main-clone-write': 1, 'main-clone-git': 1, 'main-clone-remove': 1, credentials: 1, 'env-export': 1, destructive: 0, 'guard-failure': 0, other: 0 });
JS
G metrics --json > "$R/guard-noleak.json" 2>&1 || fail 'metrics guard re-run'
for canary in 'pwn-canary' 'read-only main clone' 'gojo env'; do
  ! grep -q "$canary" "$R/guard-noleak.json" || { cat "$R/guard-noleak.json"; fail "guard block leaked '$canary' into metrics"; }
done
ok 'guard-block reporting leaks no command or denial reason'
# Blocks respect --since: entries from before the date are dropped.
printf '{"at":"2026-11-01T00:00:00.000Z","tool":"Bash","category":"other"}\n' >> "$COUNTER"
G metrics --since 2026-12-01 --json | node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.exit(j.guard.blocks === 5 && j.guard.byCategory.other === 0 ? 0 : 1)' \
  && ok 'guard blocks older than --since are excluded' || fail 'guard --since'
# The guard-failure category: the unit contract the hook-side catch will use.
node --input-type=module - "$B" "$WS" "$GOJO_STATE_DIR" <<'JS' && ok 'a guard-failure block persists with its category and counts in metrics' || fail 'guard-failure category'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [bundle, ws, state] = process.argv.slice(2);
const { guardCategory, recordGuardBlock } = await import(`${bundle}/src/hooks/infra.mjs`);
assert.equal(guardCategory("gojo's Bash guard failed (boom), so the action is denied to be safe"), 'guard-failure');
const file = recordGuardBlock(ws, { tool: 'Bash', category: 'guard-failure' });
assert.ok(file);
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
assert.equal(JSON.parse(lines.at(-1)).category, 'guard-failure');
JS
G metrics --json > "$R/gf.json" 2> "$R/gf.err" || { cat "$R/gf.err"; fail 'metrics with a guard-failure block'; }
node - "$R/gf.json" <<'JS' && ok 'metrics counts guard-failure blocks under their own category' || { cat "$R/gf.json"; fail 'guard-failure metrics'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.guard.byCategory['guard-failure'], 1); assert.equal(j.guard.blocks, 7);
JS
# End to end: a guard that crashes for a guarded tool still denies, counts the
# failure, and never lets the crash payload near the counter.
before_crash=$(grep -c . "$COUNTER")
(cd "$WS" && printf '%s' '{"tool_name":"Bash","cwd":123,"tool_input":{"command":"echo CANARY-CMD > /x/CANARY-PATH"}}' \
  | node "$B/gojo.mjs" hook pre-tool-use) > "$R/crash.json" 2>/dev/null
deny_of < "$R/crash.json" || { cat "$R/crash.json"; fail 'a crashing guard did not deny'; }
[[ "$(grep -c . "$COUNTER")" == "$((before_crash + 1))" ]] || { cat "$COUNTER"; fail 'a crashing guard did not record exactly one block'; }
node - "$COUNTER" <<'JS' && ok 'a crashing guard denies and records one guard-failure block with only time, tool and category' || { cat "$COUNTER"; fail 'guard-failure e2e'; }
const assert = require('node:assert/strict');
const fs = require('node:fs');
const e = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).at(-1));
assert.deepEqual(Object.keys(e).sort(), ['at', 'category', 'tool']);
assert.equal(e.tool, 'Bash'); assert.equal(e.category, 'guard-failure');
JS
! grep -rq 'CANARY' "$GOJO_STATE_DIR/guard-blocks" || { grep -rn 'CANARY' "$GOJO_STATE_DIR/guard-blocks"; fail 'crash payload leaked into the counter'; }
G metrics --json > "$R/gf2.json" 2> "$R/gf2.err" || { cat "$R/gf2.err"; fail 'metrics after a guard crash'; }
node - "$R/gf2.json" <<'JS' && ok 'metrics counts the crashed guard under guard-failure' || { cat "$R/gf2.json"; fail 'guard-failure e2e metrics'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.guard.byCategory['guard-failure'], 2); assert.equal(j.guard.blocks, 8);
JS
# The fail-open regression: an unusable state dir must not eat the crash deny.
(cd "$WS" && printf '%s' '{"tool_name":"Write","cwd":7,"tool_input":{"file_path":"a.txt"}}' \
  | GOJO_STATE_DIR=/dev/null/x node "$B/gojo.mjs" hook pre-tool-use) > "$R/crash-unwritable.json" 2>/dev/null
rc=$?
deny_of < "$R/crash-unwritable.json" && [[ $rc -eq 0 ]] \
  && ok 'with an unusable state dir a crashing guard still denies and exits 0' || { cat "$R/crash-unwritable.json"; fail 'unwritable crash fail-open'; }
# A crashing read-only tool neither denies nor counts.
before_read=$(grep -c . "$COUNTER")
(cd "$WS" && printf '%s' '{"tool_name":"Read","cwd":123,"tool_input":{"file_path":"/x/CANARY-PATH"}}' \
  | node "$B/gojo.mjs" hook pre-tool-use) > "$R/crash-read.json" 2>/dev/null
[[ ! -s "$R/crash-read.json" && "$(grep -c . "$COUNTER")" == "$before_read" ]] \
  && ok 'a crashing read-only guard neither denies nor counts a block' || { cat "$R/crash-read.json"; fail 'read crash side effects'; }
# A symlinked counter file is never followed; the block is dropped, not written through.
mv "$COUNTER" "$COUNTER.real"
ln -s "$R/symlink-target-canary.jsonl" "$COUNTER"
node --input-type=module - "$B" "$WS" <<'JS' && [[ ! -e "$R/symlink-target-canary.jsonl" ]] && ok 'a symlinked counter file is never followed' || fail 'symlinked counter'
import assert from 'node:assert/strict';
const [bundle, ws] = process.argv.slice(2);
const { recordGuardBlock } = await import(`${bundle}/src/hooks/infra.mjs`);
assert.equal(recordGuardBlock(ws, { tool: 'Write', category: 'main-clone-write' }), null);
JS
rm -f "$COUNTER"; mv "$COUNTER.real" "$COUNTER"
# An unwritable state dir never turns a denial into an allow.
printf '%s' '{"tool_name":"Read","cwd":"'$MAIN'","tool_input":{"file_path":"'$GOJO_SECRETS_FILE'"}}' \
  | GOJO_STATE_DIR=/dev/null/x node "$B/gojo.mjs" hook pre-tool-use | deny_of \
  && ok 'a counter that cannot be written still leaves the denial standing' || fail 'unwritable counter changed the decision'
# The counter is bounded: the newest GUARD_BLOCK_LIMIT entries survive a write past twice that size.
node --input-type=module - "$B" "$WS" "$COUNTER" <<'JS' && ok 'the counter keeps at most the newest 1000 entries' || fail 'counter bound'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [bundle, ws, counter] = process.argv.slice(2);
const { recordGuardBlock, readGuardBlocks, GUARD_BLOCK_LIMIT } = await import(`${bundle}/src/hooks/infra.mjs`);
fs.writeFileSync(counter, '');
const entry = '{"at":"2026-11-01T00:00:00.000Z","tool":"Bash","category":"other"}';
for (let i = 0; i < 4000; i++) fs.appendFileSync(counter, `${entry}\n`);
const file = recordGuardBlock(ws, { tool: 'Write', category: 'main-clone-write' });
assert.ok(file);
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
assert.equal(lines.length, GUARD_BLOCK_LIMIT);
const blocks = readGuardBlocks(ws);
assert.equal(blocks.length, GUARD_BLOCK_LIMIT);
assert.equal(blocks.at(-1).category, 'main-clone-write');
JS

# 8. the additive lifecycle in gojo status: derived, local, and bounded for completed tasks
rm -f "$TASKS"/AGG-*.json
mkrecord LC-old - "2026-12-01T00:00:00Z" "2026-12-01T01:00:00Z" # a record from an older gojo: no status, no checkpoints
mkrecord LC-push active "2026-12-01T00:00:00Z" "2026-12-01T02:00:00Z" \
  '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"finish":{"pushedAt":"2026-12-01T01:30:00Z"}}]}'
mkrecord LC-review active "2026-12-01T00:00:00Z" "2026-12-01T03:00:00Z" \
  '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"finish":{"prCreatedAt":"2026-12-01T02:30:00Z"}}]}'
mkrecord LC-partpub active "2026-12-01T00:00:00Z" "2026-12-01T04:00:00Z" \
  '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"finish":{"pushedAt":"2026-12-01T02:30:00Z"}},{"ref":"shop/secondref","path":"repos/shop/secondref","baseRef":"origin/main","baseCommit":null}]}'
mkrecord LC-partclean active "2026-12-01T00:00:00Z" "2026-12-01T05:00:00Z" \
  '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"cleanedAt":"2026-12-01T04:30:00Z"},{"ref":"shop/secondref","path":"repos/shop/secondref","baseRef":"origin/main","baseCommit":null}]}'
mkrecord LC-started started "2026-12-01T00:00:00Z" "2026-12-01T01:00:00Z" # an exotic status string passes through untouched
for n in 1 2 3 4 5 6 7 8 9 10 11 12; do
  hour=$(printf '%02d' "$n")
  mkrecord "LC-m$n" merged "2026-12-01T00:00:00Z" "2026-12-01T${hour}:00:00Z" \
    '{"repos":[{"ref":"shop/canaryref","path":"repos/shop/canaryref","baseRef":"origin/main","baseCommit":null,"cleanedAt":"2026-12-01T08:00:00Z"}]}'
done
: > "$CALLS"
G status --json > "$R/life.json" 2> "$R/life.err" || { cat "$R/life.err"; fail 'lifecycle status json'; }
G status > "$R/life.txt" 2> "$R/life-2.err" || { cat "$R/life-2.err"; fail 'lifecycle status text'; }
no_provider_calls 'status lifecycle reporting makes no provider calls'
node - "$R/life.json" <<'JS' && ok 'the lifecycle is derived from finish checkpoints; old records project as active' || { cat "$R/life.json"; fail 'lifecycle projection'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const rows = j.tasks.active.filter((t) => t.id.startsWith('LC-'));
const byId = new Map(rows.map((t) => [t.id, t]));
// Old records (no status, no checkpoints) and exotic status strings still project; the lifecycle is content-derived.
assert.equal(byId.get('LC-old').lifecycle, 'active');
assert.equal(byId.get('LC-old').status, undefined);
assert.equal(byId.get('LC-started').status, 'started');
assert.equal(byId.get('LC-started').lifecycle, 'active');
assert.equal(byId.get('LC-push').lifecycle, 'partially-published');
assert.equal(byId.get('LC-review').lifecycle, 'in-review');
assert.equal(byId.get('LC-partpub').lifecycle, 'partially-published');
assert.equal(byId.get('LC-partclean').lifecycle, 'partially-cleaned');
assert.ok(!rows.some((t) => t.id.startsWith('LC-m')), 'merged records are not active');
// Repository-level lifecycle rides along for each task.
assert.equal(byId.get('LC-partclean').repositoryStatus.map((r) => r.lifecycle).sort().join(), 'active,cleaned');
JS
node - "$R/life.json" <<'JS' && ok 'completed tasks are bounded to the newest 10, newest first, with the true total' || { cat "$R/life.json"; fail 'bounded completed'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.tasks.completedTotal, 12);
assert.equal(j.tasks.completed.length, 10);
assert.equal(j.tasks.completed[0].id, 'LC-m12'); // newest updated first
assert.equal(j.tasks.completed[9].id, 'LC-m3');
assert.equal(j.tasks.completed[0].lifecycle, 'merged');
assert.ok(j.tasks.completed.every((t) => t.mergedAt === null || typeof t.mergedAt === 'string'));
JS
grep -q 'completed tasks: 12' "$R/life.txt" && ok 'the text status names the completed total' || { cat "$R/life.txt"; fail 'completed text line'; }
G metrics --json > "$R/life-metrics.json" 2> "$R/life-metrics.err" || { cat "$R/life-metrics.err"; fail 'metrics after lifecycle'; }
node - "$R/life-metrics.json" <<'JS' && ok 'status and metrics agree on every lifecycle state' || { cat "$R/life-metrics.json"; fail 'lifecycle agreement'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(j.tasks.byLifecycle, { active: 2, 'partially-published': 2, 'in-review': 1, 'partially-cleaned': 1, merged: 12 });
assert.equal(j.tasks.total, 18);
JS

echo "PASS: $pass pilot-metrics tests"
