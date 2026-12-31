#!/bin/bash
# The local gojo branch: gojo repo branch, merges in sync and repo update, the
# lock staying on the reference branch, docs tasks, and nothing ever pushed.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GOJO_CONFIG_HOME="$R/home/.config/gojo"
export GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR HERDR_SESSION HERDR_SOCKET_PATH GIT_SSH GIT_SSH_COMMAND

G() { node "$SOURCE/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1"; exit 1; }
jq_() { node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));const v=new Function("j",process.argv[1])(j);if(!v){console.error("assertion failed: "+process.argv[1]);process.exit(1)}' "$1"; }
sha() { git -C "$1" rev-parse "${2:-HEAD}"; }
refuses() { local want=$1; shift; if "$@" > "$R/out" 2>&1; then cat "$R/out"; return 1; fi; grep -q -- "$want" "$R/out" || { cat "$R/out"; return 1; }; }

mkremote() { # develop with a source file, all under one bare remote
  local seed="$R/seed-$1"
  git init -qb develop "$seed"; mkdir "$seed/src"; echo one > "$seed/src/a.txt"; echo "$1" > "$seed/README.md"
  [[ -z ${2:-} ]] || { mkdir "$seed/$2"; echo x > "$seed/$2/x.md"; }
  # Rules from the repository must not make gojo-docs/ look modified.
  printf '* text eol=crlf\n' > "$seed/.gitattributes"
  git -C "$seed" add . && git -C "$seed" commit -qm init && git clone -q --bare "$seed" "$R/$1.git"
}
advance() {
  local tmp="$R/push-$RANDOM"
  git clone -q -b develop "$R/$1.git" "$tmp" && echo "$RANDOM" >> "$tmp/src/a.txt" && git -C "$tmp" commit -qam advance && git -C "$tmp" push -q origin develop && rm -rf "$tmp"
}
mkremote api; mkremote web; mkremote own Gojo-Docs; mkremote dirty
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p"
echo '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
echo '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"; echo '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
items=''; for n in api web own dirty; do items="$items${items:+,}{\"path\":\"repos/T/$n\",\"repo\":\"$R/$n.git\",\"ref\":\"develop\"}"; done
echo "{\"schemaVersion\":1,\"profile\":\"p\",\"teamName\":\"team\",\"repositories\":{\"root\":\"repos\",\"submodules\":false,\"items\":[$items]}}" > "$W/domain.json"
git -C "$W" init -qb main
S() { G sync --workspace "$W" --no-plugins --no-mcp --no-agents "$@"; }
B() { G repo branch "$@" --workspace "$W"; }
S --update-lock > "$R/sync.log" 2>&1 || { cat "$R/sync.log"; fail 'setup sync'; }
C="$W/repos/T"; cp "$W/domain.json" "$R/domain.before"; cp "$W/domain.lock.json" "$R/lock.before"
refs() { for n in api web own dirty; do git -C "$R/$n.git" for-each-ref --format='%(refname)'; done; }
REFS=$(refs)

# ── create ──────────────────────────────────────────────────────────────────
echo change >> "$C/dirty/README.md"
B > "$R/dry" 2>&1 || { cat "$R/dry"; fail 'dry run'; }
grep -q 'repos/T/api: would create' "$R/dry" && [[ -z $(git -C "$C/api" branch --list gojo) ]] && ok 'the default is a dry run' || { cat "$R/dry"; fail 'dry run'; }
refuses 'needs repository names or --all' B --apply && ok '--apply needs names or --all' || fail 'bare apply'
B --all --apply --json > "$R/apply.json"; [[ $? = 1 ]] || fail 'skips must exit 1'
jq_ 'const a=Object.fromEntries(j.repositories.map(r=>[r.path.split("/")[2],r]));return a.api.action==="create"&&a.web.action==="create"&&a.own.action==="skip"&&/own gojo-docs|already exists/.test(a.own.reason)&&a.dirty.reason==="uncommitted changes"' < "$R/apply.json" && ok 'creates for clean clones; skips a dirty one and one with its own Gojo-Docs' || { cat "$R/apply.json"; fail 'apply rows'; }
git -C "$C/dirty" checkout -q README.md
[[ $(git -C "$C/api" branch --show-current) = gojo && -f $C/api/gojo-docs/README.md && -z $(git -C "$C/api" status --porcelain) ]] && ok 'the clone is on gojo, has gojo-docs/ and is clean despite eol rules' || fail 'checkout'
cmp -s "$W/domain.json" "$R/domain.before" && cmp -s "$W/domain.lock.json" "$R/lock.before" && ok 'domain.json and the lock are unchanged' || fail 'shared files'
S --frozen > "$R/frozen" 2>&1 && ok 'sync --frozen accepts a gojo clone at the locked reference commit' || { cat "$R/frozen"; fail frozen; }
G status --json --workspace "$W" | jq_ 'const r=j.repositories.find(r=>r.path==="repos/T/api");return r.branch==="gojo"&&r.commit===r.locked&&!r.drift' && ok 'status reports the reference commit, without drift' || fail status
( cd "$C/api" && ! git push -q 2>/dev/null ) && ok 'a plain git push from the clone fails' || fail 'plain push'

# ── merge on update and sync ────────────────────────────────────────────────
advance api
G repo update T/api --json --workspace "$W" | jq_ 'return j[0].status==="updated"&&j[0].gojo===true' || fail 'update row'
tip=$(sha "$R/api.git" develop)
[[ $(git -C "$C/api" rev-parse HEAD^2) = "$tip" && -z $(git -C "$C/api" diff --name-only "$tip" HEAD -- . ':!gojo-docs') && -f $C/api/gojo-docs/README.md && -z $(git -C "$C/api" status --porcelain) ]] && ok 'repo update merges develop into gojo with two parents and keeps the docs' || fail merge
advance web; S > "$R/sync2" 2>&1 || { cat "$R/sync2"; fail 'sync'; }
git -C "$C/web" merge-base --is-ancestor "$(sha "$R/web.git" develop)" HEAD && ok 'gojo sync merges too' || { cat "$R/sync2"; fail 'sync merge'; }
G repo update T/web --json --workspace "$W" | jq_ 'return j[0].status==="up-to-date"' && ok 'a second update is a no-op' || fail noop
S --update-lock > "$R/lock.log" 2>&1 || { cat "$R/lock.log"; fail 'update-lock'; }
jq_ "return j.repositories['repos/T/api'].commit==='$tip'&&j.repositories['repos/T/api'].requestedRef==='develop'" < "$W/domain.lock.json" && ok '--update-lock pins the develop commit, never the local gojo commit' || fail 'lock commit'

# ── docs task ───────────────────────────────────────────────────────────────
refuses 'no local gojo branch' G start d0 --repos T/own --docs --local --workspace "$W" && ok 'a docs task needs the gojo branch' || fail 'docs on plain clone'
refuses 'reserved' G start x --branch gojo/x --repos T/api --workspace "$W" && ok 'task branches gojo and gojo/* are refused' || fail reserved
F() { G finish "$@" --workspace "$W"; }
G start docs-1 --repos T/api,T/web --docs --local --json --workspace "$W" > "$R/start.json" 2> "$R/start.err" || { cat "$R/start.err"; fail 'start --docs'; }
WT=$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(require("path").resolve(process.argv[2],j.repos[0].path))' "$R/start.json" "$W")
WT2=${WT/\/api\///web/}
[[ -f $WT/gojo-docs/README.md ]] && ok 'the docs worktree starts from gojo' || fail 'docs worktree'
# Before 0.42.0 plain --docs meant this task; its record (docs: true, no kind) goes on without --local, here and in finish below.
jq_ 'return j.docs===true&&!("kind" in j)' < "$R/start.json" && G start docs-1 --docs --json --workspace "$W" 2> /dev/null | jq_ 'return j.docs===true&&j.repos.length===2' && G start docs-1 --json --workspace "$W" 2> /dev/null | jq_ 'return j.docs===true' && ok 'a local docs task from an older gojo resumes without --local' || fail 'old docs record'
echo '<b>' > "$WT/gojo-docs/page.html"; git -C "$WT" add . && git -C "$WT" commit -qm html
refuses 'not Markdown' F docs-1 && ok 'other file types are refused' || fail 'html'
git -C "$WT" rm -q gojo-docs/page.html; echo x > "$WT/src/b.txt"; git -C "$WT" add . && git -C "$WT" commit -qm code
refuses 'outside gojo-docs' F docs-1 --apply && ok 'changes outside gojo-docs/ are refused' || fail outside
git -C "$WT" rm -q src/b.txt; echo '# Flow' > "$WT/gojo-docs/flow.md"; echo 'graph TD; A-->B' > "$WT/gojo-docs/flow.mmd"; git -C "$WT" add . && git -C "$WT" commit -qm docs
before=$(sha "$C/api"); F docs-1 > "$R/plan" 2>&1 || { cat "$R/plan"; fail plan; }
grep -q 'flow.md' "$R/plan" && [[ $(sha "$C/api") = "$before" ]] && ok 'finish without --apply changes nothing' || { cat "$R/plan"; fail 'dry finish'; }
advance api; G repo update T/api --workspace "$W" > /dev/null 2>&1 || fail 'advance under a task'
moved=$(sha "$C/api"); F docs-1 --apply > "$R/fin" 2>&1 || { cat "$R/fin"; fail 'finish apply'; }
[[ $(sha "$C/api" HEAD^) = "$moved" && -f $C/api/gojo-docs/flow.md && $(git -C "$C/api" diff --name-only "$moved" HEAD | sort | tr '\n' ' ') = 'gojo-docs/flow.md gojo-docs/flow.mmd ' ]] && ok 'finish --apply adds one docs-only commit, even after develop moved' || { cat "$R/fin"; fail 'docs commit'; }
after=$(sha "$C/api"); F docs-1 --apply > /dev/null 2>&1 && [[ $(sha "$C/api") = "$after" ]] && ok 'finishing twice changes nothing' || fail repeat
F docs-1 --cleanup > "$R/clean" 2>&1 && [[ ! -e $WT && -z $(git -C "$C/api" branch --list docs-1) ]] && ok 'cleanup removes landed docs worktrees' || { cat "$R/clean"; fail cleanup; }

# two tasks editing the docs at once
for t in a b; do G start "docs-$t" --repos T/web --docs --local --workspace "$W" > /dev/null 2>&1 || fail "start docs-$t"; D=${WT2/docs-1/docs-$t}; echo "$t" > "$D/gojo-docs/$t.md"; git -C "$D" add . && git -C "$D" commit -qm "$t"; done
F docs-a --apply > /dev/null 2>&1 || fail 'docs-a'
refuses 'git merge heads/gojo' F docs-b --apply && ok 'a second concurrent docs task must merge gojo first' || fail concurrent
git -C "$D" merge -q --no-edit gojo && F docs-b --apply > "$R/b" 2>&1 && [[ -f $C/web/gojo-docs/a.md && -f $C/web/gojo-docs/b.md ]] && ok 'after merging, both sets of docs are kept' || { cat "$R/b"; fail 'merged docs'; }

# ── code tasks stay on develop ──────────────────────────────────────────────
G start code-1 --repos T/web --workspace "$W" > /dev/null 2>&1 || fail 'code start'
K=${WT2/docs-1/code-1}
[[ $(sha "$K") = $(sha "$R/web.git" develop) && ! -e $K/gojo-docs ]] && ok 'a code task still starts from origin/develop' || fail 'code base'
git -C "$K" merge -q --no-edit gojo 2>/dev/null
refuses 'commits from the local gojo branch' F code-1 && ok 'finish blocks a code task that contains gojo commits' || fail 'reverse guard'

# ── broken invariant, untrack, return ───────────────────────────────────────
echo bad >> "$C/web/src/a.txt"; git -C "$C/web" commit -qam 'by hand'
advance web; h=$(sha "$C/web")
G repo update T/web --json --workspace "$W" > "$R/bad.json"
jq_ 'return j[0].status==="skipped"&&/outside gojo-docs/.test(j[0].reason)' < "$R/bad.json" && [[ $(sha "$C/web") = "$h" ]] && ok 'a code commit on gojo stops updates and nothing moves' || { cat "$R/bad.json"; fail invariant; }
refuses 'cannot lock repos/T/web' S --update-lock && ok 'the lock refuses it as well' || fail 'lock refuse'
B T/api --untrack --apply > "$R/un" 2>&1 && [[ $(git -C "$C/api" branch --show-current) = develop && ! -e $C/api/gojo-docs && -n $(git -C "$C/api" branch --list gojo) ]] && ok '--untrack returns to develop and keeps the branch' || { cat "$R/un"; fail untrack; }
advance api; G repo update T/api --workspace "$W" > /dev/null 2>&1 || fail 'plain update'
B T/api --apply > "$R/re" 2>&1; G repo update T/api --workspace "$W" > /dev/null 2>&1
[[ -f $C/api/gojo-docs/flow.md && $(git -C "$C/api" rev-parse HEAD^2) = $(sha "$R/api.git" develop) ]] && ok 'returning to gojo brings the docs back and catches up' || { cat "$R/re"; fail re-enter; }
[[ $(refs) = "$REFS" ]] && ok 'no branch or tag was ever pushed to any remote' || { refs; fail 'remote refs'; }
echo "$pass checks passed"
