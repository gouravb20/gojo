#!/bin/bash
# gojo start: one command creates a worktree per repository on one shared
# branch, records the task, and can resume or roll back.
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
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

# One seed repository behind two bare remotes; each declared repo is a clone.
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
git -C "$SEED" checkout -qb develop; echo work > "$SEED/develop.txt"; commit "$SEED" develop
DEVELOP=$(git -C "$SEED" rev-parse develop)
git -C "$SEED" clone -q --bare "$SEED" "$R/shared.git"
git -C "$SEED" clone -q --bare "$SEED" "$R/pipeline.git"
for repo in schema producer consumer api; do git -C "$SEED" clone -q "$R/shared.git" "$WS/repos/shop/$repo"; done
git -C "$SEED" clone -q "$R/pipeline.git" "$WS/repos/shop/pipeline"
git -C "$SEED" clone -q "$R/shared.git" "$WS/repos/billing/api"

python3 -I - "$WS" "$SOURCE" <<'PY'
import json, sys
ws, source = sys.argv[1], sys.argv[2]
d = json.load(open(f'{source}/domain.example.json'))
d['repositories'] = {'root': 'repos', 'items': [
  {'path': 'repos/shop/schema', 'repo': 'git@github.com:acme/schema.git'},
  {'path': 'repos/shop/producer', 'repo': 'git@github.com:acme/producer.git'},
  {'path': 'repos/shop/consumer', 'repo': 'git@github.com:acme/consumer.git'},
  {'path': 'repos/shop/pipeline', 'repo': 'git@ssh.dev.azure.com:v3/acme/Shop/pipeline.git'},
  {'path': 'repos/shop/api', 'repo': 'git@github.com:acme/shop-api.git'},
  {'path': 'repos/billing/api', 'repo': 'git@github.com:acme/billing-api.git'},
], 'submodules': False}
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
json.dump({'version': 1, 'repository_groups': ['shop', 'billing'], 'task_directory': 'preserve',
           'context_root': '.gojo/context/active', 'development_branch_priority': ['develop', 'master'],
           'master_first_patterns': [], 'master_branch_priority': ['master', 'develop']},
          open(f'{ws}/.gojo/worktree-policy.json', 'w'), indent=2)
PY
git -C "$WS" init -qb main
RECORD="$WS/.gojo/context/tasks/fix-login.json"

# 1. one command, three worktrees on one branch
G start fix-login --repos schema,producer,consumer > "$R/one.log" 2>&1 || { cat "$R/one.log"; fail 'start failed'; }
for repo in schema producer consumer; do
  DEST="$WS/.worktrees/shop/$repo/fix-login"
  [[ -d "$DEST/.git" || -f "$DEST/.git" ]] && [[ "$(git -C "$DEST" branch --show-current)" == fix-login ]] \
    && [[ "$(git -C "$DEST" rev-parse HEAD)" == "$DEVELOP" ]] && ok "1 $repo: worktree on branch fix-login at the develop base" \
    || { cat "$R/one.log"; fail "1 $repo worktree"; }
done
grep -q 'merge order: shop/schema -> shop/producer -> shop/consumer' "$R/one.log" && ok '1 the merge order is printed' || { cat "$R/one.log"; fail '1 merge order'; }
grep -q "cd $WS/.worktrees/shop/schema/fix-login && claude --add-dir $WS/.worktrees/shop/producer/fix-login --add-dir $WS/.worktrees/shop/consumer/fix-login" "$R/one.log" \
  && ok '1 the launch line opens the sibling worktrees' || { cat "$R/one.log"; fail '1 launch line'; }

DEVELOP="$DEVELOP" node - "$RECORD" <<'JS' && ok '1 the task record is written with the three repos in merge order' || fail '1 record'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(r.schema, 1);
assert.equal(r.id, 'fix-login');
assert.equal(r.branch, 'fix-login');
assert.equal(r.status, 'active');
assert.deepEqual(r.mergeOrder, ['shop/schema', 'shop/producer', 'shop/consumer']);
assert.equal(r.workItem, null);
assert.deepEqual(r.repos.map((x) => x.ref), ['shop/schema', 'shop/producer', 'shop/consumer']);
assert.equal(r.repos[0].baseCommit, process.env.DEVELOP);
assert.ok(r.repos.every((x) => x.path.startsWith('.worktrees/shop/')));
JS

MARKERS="$WS/repos/shop/schema/.git/gojo-worktrees"
[[ -n "$(ls "$MARKERS" 2>/dev/null)" ]] && grep -q '"task_id": "fix-login"' "$MARKERS"/*.json \
  && ok '1 the worktree marker records the task id' || fail '1 marker task_id'
[[ "$(cd "$WS/.worktrees/shop/schema/fix-login" && G worktree whoami --json)" == *'"taskId": "fix-login"'* ]] \
  && ok '1 worktree whoami reports the task id' || fail '1 whoami'

# 2. --order restates the merge order; a wrong set is refused
G start order-me --repos consumer,schema --order schema,consumer > "$R/order.log" 2>&1 || { cat "$R/order.log"; fail '2 start --order failed'; }
node - "$WS/.gojo/context/tasks/order-me.json" <<'JS' && ok '2 --order decides the merge order' || fail '2 order'
const assert = require('node:assert/strict');
assert.deepEqual(JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8')).mergeOrder, ['shop/schema', 'shop/consumer']);
JS
G start bad-order --repos schema,producer --order schema > "$R/badorder.log" 2>&1 && fail '2 wrong --order accepted' || true
grep -q -- '--order must arrange the chosen repositories' "$R/badorder.log" && ok '2 a --order that is not the same set is refused' || { cat "$R/badorder.log"; fail '2 bad order'; }

# 3. re-running adopts the existing worktrees and creates no duplicates
G start fix-login --repos schema,producer,consumer > "$R/again.log" 2>&1 || { cat "$R/again.log"; fail '3 re-run failed'; }
[[ "$(grep -c 'existing worktree adopted' "$R/again.log")" == 3 ]] && ok '3 re-running adopts all three worktrees' || { cat "$R/again.log"; fail '3 adopt'; }
[[ "$(find "$WS/.worktrees" -mindepth 3 -maxdepth 3 -type d | wc -l | tr -d ' ')" == 5 ]] && ok '3 no duplicate worktrees were created' || fail '3 duplicates'

# 4. re-running without --repos uses the record's repositories
G worktree remove shop consumer fix-login > "$R/rm.log" 2>&1 || { cat "$R/rm.log"; fail '4 remove failed'; }
G start fix-login > "$R/resume.log" 2>&1 || { cat "$R/resume.log"; fail '4 resume failed'; }
[[ -d "$WS/.worktrees/shop/consumer/fix-login/.git" || -f "$WS/.worktrees/shop/consumer/fix-login/.git" ]] \
  && ok '4 a re-run without --repos fills the missing worktree from the record' || { cat "$R/resume.log"; fail '4 resume'; }

# 5. a short name must be unambiguous; an undeclared name is refused before anything is created
G start ambiguous --repos api > "$R/amb.log" 2>&1 && fail '5 ambiguous accepted' || true
grep -q "'api' is ambiguous: billing/api, shop/api" "$R/amb.log" && ok '5 an ambiguous short name lists both candidates' || { cat "$R/amb.log"; fail '5 ambiguous'; }
G start undeclared --repos schema,nosuch > "$R/und.log" 2>&1 && fail '5 undeclared accepted' || true
grep -q "'nosuch' is not declared in domain.json" "$R/und.log" && ok '5 an undeclared repository is refused' || { cat "$R/und.log"; fail '5 undeclared'; }
[[ ! -e "$WS/.worktrees/shop/schema/undeclared" ]] && ! git -C "$WS/repos/shop/schema" show-ref --verify --quiet refs/heads/undeclared \
  && ok '5 and the valid repository was left untouched' || fail '5 partial creation'

# 6. work items: ADO-7 with an Azure DevOps remote, owner/repo#42 with a GitHub remote
G start ADO-7 --repos pipeline > "$R/ado.log" 2>&1 || { cat "$R/ado.log"; fail '6 ADO start failed'; }
node - "$WS/.gojo/context/tasks/ADO-7.json" <<'JS' && ok '6 ADO-7 links to the Azure Boards work item of the declared org and project' || fail '6 ado link'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(r.workItem, { provider: 'azure-boards', url: 'https://dev.azure.com/acme/Shop/_workitems/edit/7' });
JS
G start acme/producer#42 --repos producer > "$R/gh.log" 2>&1 || { cat "$R/gh.log"; fail '6 issue start failed'; }
node - "$WS/.gojo/context/tasks/acme-producer-42.json" <<'JS' && ok '6 owner/repo#42 links to the GitHub issue' || fail '6 issue link'
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.deepEqual(r.workItem, { provider: 'github', url: 'https://github.com/acme/producer/issues/42' });
assert.equal(r.slug, 'acme-producer-42');
JS

# 6b. titles: -m and --title name the task; otherwise az/gh supply the work item's own title when they can
export GOJO_TITLE_LOOKUP=0
G start titled-1 --repos schema -m "Fix the login redirect" > "$R/t1.log" 2>&1 && G start titled-2 --repos schema --title "Add coupons" > "$R/t2.log" 2>&1 \
  || { cat "$R/t1.log" "$R/t2.log"; fail '6b title start'; }
[[ $(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).title' "$WS/.gojo/context/tasks/titled-1.json") == "Fix the login redirect" ]] \
  && [[ $(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).title' "$WS/.gojo/context/tasks/titled-2.json") == "Add coupons" ]] \
  && ok '6b -m and --title record the task title' || fail '6b titles'
mkdir -p "$R/stubs"
printf '#!/bin/bash\n[[ ${AZURE_EXTENSION_USE_DYNAMIC_INSTALL:-} == no ]] || exit 3\nprintf "%%s\\n" "$*" >> "%s/az.calls"\nprintf "Pipeline \\033[31mfails\\033[0m on main\\n"\n' "$R" > "$R/stubs/az"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" >> "%s/gh.calls"\nprintf "Producer drops events\\n"\n' "$R" > "$R/stubs/gh"
chmod +x "$R/stubs/az" "$R/stubs/gh"
PATH="$R/stubs:$PATH" GOJO_TITLE_LOOKUP=1 G start ADO-8 --repos pipeline > "$R/t3.log" 2>&1 || { cat "$R/t3.log"; fail '6b lookup start'; }
PATH="$R/stubs:$PATH" GOJO_TITLE_LOOKUP=1 G start acme/producer#43 --repos producer > "$R/t4.log" 2>&1 || { cat "$R/t4.log"; fail '6b gh lookup start'; }
[[ $(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).title' "$WS/.gojo/context/tasks/ADO-8.json") == "Pipeline fails on main" ]] \
  && grep -Fq -- 'boards work-item show --id 8 --organization https://dev.azure.com/acme --project Shop' "$R/az.calls" \
  && [[ $(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).title' "$WS/.gojo/context/tasks/acme-producer-43.json") == "Producer drops events" ]] \
  && grep -Fq -- 'issue view 43 --repo acme/producer' "$R/gh.calls" \
  && ok '6b the title is read from the Azure Boards or GitHub work item (control codes stripped)' || { cat "$R/t3.log" "$R/t4.log" "$R/az.calls"; fail '6b lookup'; }
rm -f "$R/az.calls"
PATH="$R/stubs:$PATH" GOJO_TITLE_LOOKUP=1 G start ADO-9 --repos pipeline -m "mine" > "$R/t5.log" 2>&1 || { cat "$R/t5.log"; fail '6b given title start'; }
[[ ! -e "$R/az.calls" ]] && ok '6b a title given with -m skips the lookup' || fail '6b lookup despite -m'
PATH="$R/stubs:$PATH" GOJO_TITLE_LOOKUP=0 G start ADO-10 --repos pipeline > "$R/t6.log" 2>&1 || fail '6b off start'
[[ ! -e "$R/az.calls" ]] && ok '6b GOJO_TITLE_LOOKUP=0 never calls az' || fail '6b lookup not off'

# 7. a failure rolls back what this run created and writes no record
rm -rf "$R/pipeline.git" # its clone still exists, but its origin is gone
G start boom --repos schema,pipeline > "$R/boom.log" 2>&1 && fail '7 broken start succeeded' || true
grep -q 'task boom: nothing was created' "$R/boom.log" && ok '7 the failure names the task and creates nothing' || { cat "$R/boom.log"; fail '7 rollback report'; }
[[ ! -e "$WS/.worktrees/shop/schema/boom" && ! -e "$WS/.gojo/context/active/shop/schema/boom" ]] \
  && ! git -C "$WS/repos/shop/schema" show-ref --verify --quiet refs/heads/boom \
  && ! test -f "$WS/.gojo/context/tasks/boom.json" \
  && ok '7 the worktree, its notes, the branch and the record are all rolled back' || fail '7 rollback leftovers'

# 8. a branch that exists without a worktree is reported instead of reused
git -C "$WS/repos/shop/producer" branch stale-branch develop
G start stale-branch --repos producer > "$R/stale.log" 2>&1 && fail '8 stale branch accepted' || true
grep -q 'branch stale-branch already exists without a worktree' "$R/stale.log" && ok '8 a dangling branch is reported with the exact fix' || { cat "$R/stale.log"; fail '8 stale'; }

# 9. foreach --task runs in every worktree of a recorded task
[[ "$(G foreach --task fix-login -- sh -c 'echo $GOJO_REPO' | grep -v '^==>' | sort | tr '\n' ' ')" == 'consumer producer schema ' ]] \
  && ok '9 foreach --task resolves the record and runs in all three worktrees' || { G foreach --task fix-login -- sh -c 'echo $GOJO_REPO'; fail '9 foreach'; }

# 10. the record directory is local state: git never sees it
grep -q '/.gojo/context/tasks/' "$WS/.git/info/exclude" && ok '10 the task records directory is in the workspace ignore list' || fail '10 ignore list'
[[ -z "$(git -C "$WS" status --porcelain | grep 'context/tasks')" ]] && ok '10 git status does not list the task records' || { git -C "$WS" status --porcelain; fail '10 status'; }

# 11. --json prints the record and keeps notes off stdout
G start json-task --repos schema --json > "$R/json.out" 2> "$R/json.err"
node - "$R/json.out" <<'JS' && ok '11 --json prints the task record' || { cat "$R/json.out" "$R/json.err"; fail '11 json'; }
const assert = require('node:assert/strict');
const r = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
assert.equal(r.id, 'json-task');
assert.deepEqual(r.mergeOrder, ['shop/schema']);
JS
[[ ! -s "$R/json.err" ]] && ok '11 --json stays quiet on stderr' || { cat "$R/json.err"; fail '11 json stderr'; }

# 12. usage errors
G start > "$R/noid.log" 2>&1 && fail '12 bare start accepted' || true
grep -q 'usage: gojo start <work-item>' "$R/noid.log" && ok '12 gojo start without an id prints the usage' || { cat "$R/noid.log"; fail '12 no id'; }
G start 'not a valid id!' --repos schema > "$R/badid.log" 2>&1 && fail '12 bad id accepted' || true
grep -q 'usage: gojo start <work-item>' "$R/badid.log" && ok '12 an id with spaces is refused' || { cat "$R/badid.log"; fail '12 bad id'; }
G status --order a,b > "$R/order-elsewhere.log" 2>&1 && fail '12 --order accepted outside start' || true
grep -q -- '--order is only valid with gojo start' "$R/order-elsewhere.log" && ok '12 --order is refused outside gojo start' || { cat "$R/order-elsewhere.log"; fail '12 order elsewhere'; }

# 13. a submodule-mode domain starts worktrees the same way
python3 -I - "$WS" <<'PY'
import json, sys
ws = sys.argv[1]
d = json.load(open(f'{ws}/domain.json'))
d['repositories']['submodules'] = True
json.dump(d, open(f'{ws}/domain.json', 'w'), indent=2)
PY
G start sub-mode --repos schema,producer > "$R/sub.log" 2>&1 || { cat "$R/sub.log"; fail '13 submodule-mode start failed'; }
[[ -d "$WS/.worktrees/shop/schema/sub-mode/.git" || -f "$WS/.worktrees/shop/schema/sub-mode/.git" ]] \
  && ok '13 a submodule-mode domain starts worktrees the same way' || { cat "$R/sub.log"; fail '13 submodule'; }

echo "PASS: $pass task-start tests"
