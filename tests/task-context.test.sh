#!/bin/bash
# Task context at session start: in a worktree that belongs to a task record,
# SessionStart names the work item, this repository's place in the merge order,
# the sibling worktrees and how to ship. Without a record nothing changes.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # normalize TMPDIR trailing slash
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT # KEEP=1 for debugging
B=$R/bundle; mkdir -p "$B" "$R/home"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/shop" "$WS/repos/billing"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
unset GOJO_PROFILE GOJO_CONFIG_HOME

G() { node "$B/gojo.mjs" "$@"; }
H() { printf '%s' "$2" | G hook "$1"; }
deny_of() { node -e 'const t=require("fs").readFileSync(0,"utf8");if(!t.trim())process.exit(1);const j=JSON.parse(t);process.exit(j.hookSpecificOutput&&j.hookSpecificOutput.permissionDecision==="deny"?0:1)'; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

# Seed repository behind one bare remote; three declared repositories clone it.
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
git -C "$SEED" checkout -qb develop; echo work > "$SEED/develop.txt"; commit "$SEED" develop
git -C "$SEED" clone -q --bare "$SEED" "$R/shared.git"
for repo in schema producer consumer api; do git -C "$SEED" clone -q "$R/shared.git" "$WS/repos/shop/$repo"; done

python3 -I - "$WS" "$SOURCE" <<'PY'
import json, sys
ws, source = sys.argv[1], sys.argv[2]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git'},
  {'path': 'repos/shop/producer', 'repo': 'git@github.com:acme/producer.git'},
  {'path': 'repos/shop/consumer', 'repo': 'git@github.com:acme/consumer.git'},
  {'path': 'repos/shop/api', 'repo': 'git@github.com:acme/shop-api.git'},
], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop'], 'task_directory': 'preserve',
           'context_root': '.gojo/context/active', 'development_branch_priority': ['develop', 'master'],
           'master_first_patterns': [], 'master_branch_priority': ['master', 'develop']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$WS" init -qb main

SCHEMA=$WS/.worktrees/shop/schema/acme-shop-42
PRODUCER=$WS/.worktrees/shop/producer/acme-shop-42
CONSUMER=$WS/.worktrees/shop/consumer/acme-shop-42

# 1. one task, three worktrees: the record drives the status and the session context
G start acme/shop#42 --repos schema,producer,consumer -m "Fix login" > "$R/start.log" 2>&1 || { cat "$R/start.log"; fail 'start failed'; }
(cd "$PRODUCER" && G status --json --workspace "$WS") > "$R/st.json" 2> "$R/st.err" || { cat "$R/st.err"; fail 'status json'; }
node - "$R/st.json" <<'JS' && ok 'status --json exposes the record: this repo, its place, the merge order and the siblings' || { cat "$R/st.json"; fail 'task context json'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.here.taskId, 'acme/shop#42');
assert.equal(j.task.id, 'acme/shop#42');
assert.equal(j.task.title, 'Fix login');
assert.equal(j.task.url, 'https://github.com/acme/shop/issues/42');
assert.equal(j.task.ref, 'shop/producer');
assert.equal(j.task.position, 2);
assert.equal(j.task.total, 3);
assert.deepEqual(j.task.mergeOrder, ['shop/schema', 'shop/producer', 'shop/consumer']);
assert.deepEqual(j.task.siblings.map((r) => r.ref).sort(), ['shop/consumer', 'shop/schema']);
assert.equal(j.tasks.active.length, 1);
assert.deepEqual(j.tasks.active[0].mergeOrder, ['shop/schema', 'shop/producer', 'shop/consumer']);
assert.deepEqual(j.tasks.active[0].repos, ['shop/schema', 'shop/producer', 'shop/consumer']);
assert.deepEqual(j.tasks.legacy, []);
JS

H session-start "{\"cwd\":\"$PRODUCER\"}" > "$R/ss.json" 2> "$R/ss.err" || { cat "$R/ss.err"; fail 'session-start failed'; }
node - "$R/ss.json" "$SCHEMA" "$CONSUMER" <<'JS' && ok 'SessionStart names the work item, the merge order, the siblings and how to ship' || { cat "$R/ss.json"; fail 'session context'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).hookSpecificOutput.additionalContext;
const [, , , schema, consumer] = process.argv;
assert.match(j, /^task acme\/shop#42 "Fix login" - https:\/\/github\.com\/acme\/shop\/issues\/42$/m);
assert.match(j, /^here: shop\/producer \(2 of 3; merge order shop\/schema -> shop\/producer -> shop\/consumer\)$/m);
assert.match(j, /^sibling worktrees \(you may edit these; never edit repos\/\):$/m);
const lines = j.split('\n');
const width = Math.max('shop/schema'.length, 'shop/consumer'.length);
assert.ok(lines.includes(`  ${'shop/schema'.padEnd(width)}  ${schema}`), j);
assert.ok(lines.includes(`  ${'shop/consumer'.padEnd(width)}  ${consumer}`), j);
assert.ok(!j.includes('shop/producer  '), 'the current repository is not listed as its own sibling');
assert.match(j, /^ship with: gojo finish acme\/shop#42 \(dry run\), then gojo finish acme\/shop#42 --apply after the user confirms$/m);
JS

# 2. the text status carries the same context, not the bare worktree line
(cd "$PRODUCER" && G status --workspace "$WS") > "$R/st.txt" 2>&1 || { cat "$R/st.txt"; fail 'status text'; }
grep -q 'here: shop/producer (2 of 3; merge order shop/schema -> shop/producer -> shop/consumer)' "$R/st.txt" \
  && ! grep -q '(task worktree, branch' "$R/st.txt" \
  && ok 'status text replaces the bare worktree line with the task context' || { cat "$R/st.txt"; fail 'status text context'; }

# 3. no record: the old line, no task block
G worktree create shop api plain > "$R/plain.log" 2>&1 || { cat "$R/plain.log"; fail 'plain worktree'; }
H session-start "{\"cwd\":\"$WS/.worktrees/shop/api/plain\"}" > "$R/plain.json" 2>/dev/null
node - "$R/plain.json" <<'JS' && ok 'a worktree without a record keeps the old SessionStart line and gains no task block' || { cat "$R/plain.json"; fail 'plain context'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).hookSpecificOutput.additionalContext;
assert.match(j, /^here: .*\(task worktree, branch plain\)$/m);
assert.ok(!/^task /m.test(j));
assert.ok(!/^ship with:/m.test(j));
JS

# 4. a session in a main clone is unchanged
H session-start "{\"cwd\":\"$WS/repos/shop/schema\"}" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")).hookSpecificOutput.additionalContext;if(!/READ-ONLY main clone/.test(j)||/^task /m.test(j))process.exit(1)' \
  && ok 'a main clone still gets the READ-ONLY line and no task block' || fail 'main context'

# 5. sibling worktrees are editable; the main clones never are
H pre-tool-use "{\"tool_name\":\"Write\",\"cwd\":\"$PRODUCER\",\"tool_input\":{\"file_path\":\"$SCHEMA/src/new.js\"}}" | deny_of \
  && fail 'a write into a sibling worktree was denied' || ok 'a write into a sibling task worktree is allowed'
H pre-tool-use "{\"tool_name\":\"Edit\",\"cwd\":\"$PRODUCER\",\"tool_input\":{\"file_path\":\"$WS/repos/shop/schema/file.txt\"}}" | deny_of \
  && ok 'a write into a main clone is still denied from a task session' || fail 'main clone write allowed'

# 6. a damaged record never takes the session down (soft read, still exits 0)
printf '{not json' > "$WS/.gojo/context/tasks/broken.json"
(cd "$PRODUCER" && G status --json --workspace "$WS") > "$R/broken.json" 2> "$R/broken.err"
[[ $? -eq 0 ]] && node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.tasks.active.length===1&&j.tasks.invalid===1?0:1)' "$R/broken.json" \
  && ok 'a corrupt record is skipped and counted: status still works and lists the good record' || { cat "$R/broken.err"; cat "$R/broken.json"; fail 'corrupt record'; }
rm -f "$WS/.gojo/context/tasks/broken.json"

# 7. the additive status lifecycle: old records (no status) and records in
# every non-merged state stay listed; the lifecycle itself is derived from the
# finish checkpoints, so status and metrics can never disagree.
mk_lifecycle_record() { # mk_lifecycle_record ID [STATUS] [EXTRA_JSON]
  node -e '
    const fs = require("node:fs");
    const [id, status, extra] = process.argv.slice(1);
    const record = {
      schema: 1, id, slug: id, branch: id, title: `lifecycle ${id}`,
      workItem: { provider: "github", url: "https://github.com/acme/shop/issues/43" },
      created: "2026-12-01T00:00:00Z", updated: "2026-12-02T00:00:00Z",
      status: status === "-" ? undefined : status,
      repos: [{ ref: "shop/schema", path: "repos/shop/schema", base: "refs/remotes/origin/develop",
        baseRef: "origin/develop", baseCommit: null }],
      mergeOrder: ["shop/schema"],
      ...(extra ? JSON.parse(extra) : {}),
    };
    fs.writeFileSync(`${process.env.WS}/.gojo/context/tasks/${id}.json`, JSON.stringify(record, null, 2));
  ' "$@"
}
export WS
mk_lifecycle_record L-started started
mk_lifecycle_record L-pushed pushed '{"repos":[{"ref":"shop/schema","path":"repos/shop/schema","baseRef":"origin/develop","baseCommit":null,"finish":{"pushedAt":"2026-12-01T03:00:00Z"}}]}'
mk_lifecycle_record L-in-review in-review
mk_lifecycle_record L-part-pub partially-published
mk_lifecycle_record L-part-clean partially-cleaned '{"repos":[{"ref":"shop/schema","path":"repos/shop/schema","baseRef":"origin/develop","baseCommit":null,"cleanedAt":"2026-12-01T04:00:00Z"},{"ref":"shop/producer","path":"repos/shop/producer","baseRef":"origin/develop","baseCommit":null}],"mergeOrder":["shop/schema","shop/producer"]}'
mk_lifecycle_record L-old -
mk_lifecycle_record L-active active
mk_lifecycle_record L-merged merged
(cd "$WS/repos/shop/producer" && G status --json --workspace "$WS") > "$R/life.json" 2> "$R/life.err" \
  || { cat "$R/life.err"; fail 'lifecycle status json'; }
node - "$R/life.json" <<'JS' && ok 'every non-merged record stays listed with its raw status and a derived lifecycle; old records project as active' || { cat "$R/life.json"; fail 'lifecycle active'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
const rows = j.tasks.active.filter((t) => t.id.startsWith('L-'));
const byId = new Map(rows.map((t) => [t.id, t]));
for (const [id, status] of [['L-started', 'started'], ['L-pushed', 'pushed'], ['L-in-review', 'in-review'],
  ['L-part-pub', 'partially-published'], ['L-part-clean', 'partially-cleaned'], ['L-active', 'active']]) {
  assert.ok(byId.has(id), `${id} missing from tasks.active`);
  assert.equal(byId.get(id).status, status, `${id} lost its status`);
}
// The lifecycle is derived from the record's own checkpoints, never from the raw status string.
assert.equal(byId.get('L-old').lifecycle, 'active');
assert.equal(byId.get('L-old').status, undefined);
assert.equal(byId.get('L-pushed').lifecycle, 'partially-published');
assert.equal(byId.get('L-part-clean').lifecycle, 'partially-cleaned');
assert.equal(byId.get('L-started').lifecycle, 'active');
assert.ok(!rows.some((t) => t.id === 'L-merged'), 'a merged record is not active');
// A merged record lands in the bounded completed list, not nowhere.
assert.equal(j.tasks.completedTotal, 1);
assert.deepEqual(j.tasks.completed.map((t) => t.id), ['L-merged']);
assert.equal(j.tasks.completed[0].lifecycle, 'merged');
// The real record this suite started projects as a fresh active task.
const real = j.tasks.active.find((t) => t.id === 'acme/shop#42');
assert.ok(real, 'the started task is listed');
assert.equal(real.lifecycle, 'active');
JS

# 8. starting again never resets a task's lifecycle status
node -e "
const fs = require('fs'); const f = '$WS/.gojo/context/tasks/acme-shop-42.json';
const r = JSON.parse(fs.readFileSync(f, 'utf8')); r.status = 'in-review';
fs.writeFileSync(f, JSON.stringify(r, null, 2));"
G start acme/shop#42 --repos schema,producer,consumer -m "Fix login" > "$R/restart.log" 2>&1 \
  || { cat "$R/restart.log"; fail 'restart start'; }
grep -q '"status": *"in-review"' "$WS/.gojo/context/tasks/acme-shop-42.json" \
  && ok 'a second gojo start preserves the task lifecycle status instead of resetting it' \
  || fail 'lifecycle status was reset'

# 9. inside the task worktree, the session's own task block carries the lifecycle
(cd "$PRODUCER" && G status --json --workspace "$WS") > "$R/here.json" 2> "$R/here.err" \
  || { cat "$R/here.err"; fail 'status inside the worktree'; }
node - "$R/here.json" <<'JS' && ok 'status.task names the derived lifecycle, the per-repository progress and this repository' || { cat "$R/here.json"; fail 'current task lifecycle'; }
const assert = require('node:assert/strict');
const j = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(j.task.id, 'acme/shop#42');
assert.equal(j.task.lifecycle, 'active');
assert.deepEqual(j.task.counts, { total: 3, published: 0, withPr: 0, merged: 0, cleaned: 0 });
assert.equal(j.task.repositoryStatus.length, 3);
assert.equal(j.task.repository.ref, 'shop/producer');
assert.equal(j.task.repository.lifecycle, 'active');
JS
(cd "$PRODUCER" && G status --workspace "$WS") > "$R/here.txt" 2>&1 || { cat "$R/here.txt"; fail 'status text inside the worktree'; }
grep -q 'lifecycle: active (0 of 3 PRs recorded, 0 merged, 0 cleaned up)' "$R/here.txt" \
  && ok 'the text status shows the current task lifecycle line' || { cat "$R/here.txt"; fail 'lifecycle text line'; }

echo "PASS: $pass task-context tests"
