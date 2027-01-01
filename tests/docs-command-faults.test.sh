#!/bin/bash
# gojo docs, part 5: a gh or git call that fails, times out or answers nothing.
# Each call is hit in turn. The plan then says what is unknown, or decides as it
# does without the fault; it never decides the other way.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/docs-command-lib.sh" || exit 1
second_member
# Loaded into gojo: call FAULT_AT of FAULT_TOOL among those that match FAULT_ONLY ends as FAULT_KIND says. FAULT_AT=0 only logs.
cat > "$R/fault.mjs" <<'JS'
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const { FAULT_AT, FAULT_TOOL, FAULT_KIND, FAULT_ONLY, FAULT_LOG } = process.env;
for (const name of ['FAULT_AT', 'NODE_OPTIONS']) delete process.env[name]; // the fakes are node programs too
const real = cp.spawnSync;
let n = 0;
if (FAULT_AT !== undefined) {
  const ends = {
    fails: { status: 128, signal: null, stdout: '', stderr: 'injected fault' },
    killed: { status: null, signal: 'SIGKILL', stdout: '', stderr: '' },
    timeout: { status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: Object.assign(new Error(`spawnSync ${FAULT_TOOL} ETIMEDOUT`), { code: 'ETIMEDOUT' }) },
    nothing: { status: 0, signal: null, stdout: '', stderr: '' },
  };
  cp.spawnSync = (file, args, options) => {
    if (file !== FAULT_TOOL || !new RegExp(FAULT_ONLY).test(args.join(' '))) return real(file, args, options);
    n += 1;
    if (FAULT_AT !== '0' && n !== Number(FAULT_AT)) return real(file, args, options);
    fs.appendFileSync(FAULT_LOG, `${FAULT_KIND}, call ${n}: ${file} ${args.join(' ')}\n`);
    return FAULT_AT === '0' ? real(file, args, options) : ends[FAULT_KIND];
  };
  syncBuiltinESMExports();
}
JS
F() { FAULT_AT=$1 FAULT_TOOL=$2 FAULT_KIND=$3 FAULT_ONLY=$4 FAULT_LOG=$R/hit NODE_OPTIONS="--import=$R/fault.mjs" node "$B/gojo.mjs" docs finish "${@:5}"; }
show() { echo "--- $(cut -c1-300 "$R/hit")"; cat "$R/p"; echo "--- calls of the fake hosts:"; tail -5 "$FAKE/calls" | cut -c1-200; }
UNKNOWN='injected fault\|ETIMEDOUT\|gave no answer\|could not\|is unknown\|is not available\|did not answer\|is required to\|returned an empty\|PR state is unknown'
# What Git is asked before something is decided; the rest of its calls only describe.
COMMITS='--verify|merge-base|rev-list|fetch|ls-remote|update-ref'; QUESTIONS="$COMMITS|status --porc|get-url|--get|branch --show|worktree list|show-toplevel"
# sweep TOOL KIND ONLY NEVER ARGS...: hit every matching call of gojo docs finish ARGS in turn. Exit 0 means the normal
# answer, in R/normal; any other end names what is unknown. NEVER is a pattern that no output may have. `before` runs first each time.
before() { :; }
sweep() {
  local tool=$1 kind=$2 only=$3 never=$4 calls k; shift 4
  before; : > "$R/hit"; F 0 "$tool" "$kind" "$only" "$@" > "$R/p" 2>&1; normal=$?; cp "$R/p" "$R/normal"; calls=$(grep -c . "$R/hit")
  [[ $calls -gt 0 ]] || { echo "no call to hit"; show; return 1; }
  for ((k=1; k<=calls; k++)); do
    before; : > "$R/hit"; F "$k" "$tool" "$kind" "$only" "$@" > "$R/p" 2>&1; rc=$?
    if [[ -n $never ]] && grep -q -- "$never" "$R/p"; then echo "says what it must not"; show; return 1; fi
    grep -v 'base commit .* is unavailable' "$R/p" | cmp -s - "$R/normal" && [[ $rc == "$normal" ]] && continue
    [[ $rc != 0 ]] && grep -q "$UNKNOWN" "$R/p" || { echo "another answer, without a reason"; show; return 1; }
    after || { echo "changed something"; show; return 1; }
  done
}
after() { :; }
send() { start "$1" a-b/c; echo "$1" > "$TREES/$1/context/repos/a-b/c/$1.md"; G docs finish "$1" --apply > "$R/p" 2>&1 || { cat "$R/p"; fail "send $1"; }; }
bob() { G2 docs shop/api --name "$1" > "$R/b" 2>&1 && echo bob > "$W2/.worktrees/_workspace/$1/context/repos/shop/api/bob-$1.md" && G2 docs finish "$1" --apply > "$R/b" 2>&1 || { cat "$R/b"; fail "bob $1"; }; }
stale() { git -C "$WS" update-ref "refs/remotes/origin/$1" "$(git -C "$WS" rev-parse "refs/heads/$1")"; } # what this clone knew after its own push

# 1. The host. A merged session whose branch a teammate added to and nobody deleted.
send kept; mate kept; echo fix > "$R/m/context/repos/a-b/c/fix.md"; commit "$R/m" fix; git -C "$R/m" push -q; merge_pr kept keep
before() { stale kept; }; after() { [[ -f $TREES/kept/context/repos/a-b/c/kept.md ]]; }
for kind in fails timeout nothing; do
  [[ $kind == nothing ]] && only='pr list' || only=. # an empty version is a version
  sweep gh $kind "$only" 'remove the worktree' kept && grep -q 'remove the worktree' "$R/normal" || { [[ -s $R/normal ]] && cat "$R/normal"; fail "plan when gh: $kind"; }
done; ok 'gh that fails, times out or answers nothing: the plan names it and does not call the session merged'
printf '#!/bin/sh\n[ "$1" = --version ] && sleep 7\nexec node "%s/fake-provider.mjs" gh "$@"\n' "$R" > "$R/bin/gh.late"; mv "$R/bin/gh" "$R/gh.ok"; mv "$R/bin/gh.late" "$R/bin/gh"; chmod +x "$R/bin/gh"
refuses 'PR state is unknown (gh did not answer within 5 s)' G docs finish kept --cleanup && [[ -d $TREES/kept ]] && ok 'a gh that answers too late is no answer' || { cat "$R/out"; fail 'late gh'; }
mv "$R/gh.ok" "$R/bin/gh"
! F 1 git timeout ls-remote kept --cleanup > "$R/p" 2>&1 && grep -q "could not ask origin about branch kept, so its state is unknown: git did not finish within 120 s" "$R/p" && [[ -d $TREES/kept ]] && ok 'nor is an origin that answers too late, and the limit is named' || { cat "$R/p"; fail 'late origin'; }

# 2. Git. First the sessions whose next step would be a wrong one.
# A teammate reused the name after a merge commit: nothing may go to their branch.
send reused; merge_pr reused "" commit; bob reused; echo more > "$TREES/reused/context/repos/a-b/c/more.md"
before() { stale reused; }; after() { :; }
sweep git fails "$COMMITS" 'merges them first\|pull/2 (open)' reused && grep -q 'this session will use reused-2' "$R/normal" && ok "a failed git call never makes a teammate's branch this session's" || fail 'reused branch'
theirs=$(tip reused); n=$(grep -c . "$FAKE/calls"); k=0
while read -r line; do [[ $line != *'merge-base --is-ancestor'* ]] || { before; F "$(sed 's/.*call \([0-9]*\):.*/\1/' <<< "$line")" git killed "$COMMITS" reused --apply > "$R/p" 2>&1 && { cat "$R/p"; fail 'sent without an answer'; }; [[ $(tip reused) == "$theirs" ]] || fail 'pushed to a teammate'; k=$((k+1)); }; done < <(before; : > "$R/hit"; F 0 git fails "$COMMITS" reused > /dev/null 2>&1; cat "$R/hit")
[[ $k -gt 0 ]] && ok "and --apply pushes nothing there" || fail 'no ancestor question'
# The branch was rewritten before the merge: only this clone has the doc.
send lost; mate lost; git -C "$R/m" reset -q --hard origin/shop; echo mate > "$R/m/context/mate.md"; commit "$R/m" rewritten; git -C "$R/m" push -qf; merge_pr lost
before() { stale lost; }
sweep git fails "$COMMITS" 'remove the worktree with' lost && grep -q 'missing or different' "$R/normal" && ok 'nor docs that were dropped before the merge merged ones' || fail 'dropped docs'
# A commit holds a file that may not be sent.
send stray; echo s > "$TREES/stray/oops.env"; commit "$TREES/stray" oops; git -C "$TREES/stray" rm -q oops.env; git -C "$TREES/stray" commit -qm undo; sent=$(tip stray)
before() { :; }; after() { [[ $(tip stray) == "$sent" ]]; }
sweep git killed 'rev-list|merge-base|commit}|diff-tree' 'send it with' stray && grep -q 'touches oops.env' "$R/normal" && ok 'nor a commit with a file that may not be sent a clean one' || fail 'stray commit'
# A picture both sides changed waits for a decision, and somebody staged it.
start pic a-b/c; PI=$TREES/pic/context/repos/a-b/c; printf 'P\0one' > "$PI/d.png"; G docs finish pic --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'pic'; }
mate pic; printf 'P\0theirs' > "$R/m/context/repos/a-b/c/d.png"; commit "$R/m" pic; git -C "$R/m" push -q; printf 'P\0ours' > "$PI/d.png"; G docs finish pic --apply > "$R/p" 2>&1; git -C "$TREES/pic" add -A
after() { :; }
sweep git fails 'MERGE_HEAD|merge-base|HEAD:|hash-object|numstat|diff-filter|ls-files' 'send it with' pic && grep -q 'is not resolved' "$R/normal" && ok 'nor an undecided conflict a decided one' || fail 'undecided picture'

# 3. Cleanup of the merged session: it goes, or it stays and the reason is named. Every run starts from the same workspace.
cp -Rp "$WS" "$R/ws.saved"; : > "$R/hit"; stale kept; F 0 git fails "$QUESTIONS" kept --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/kept ]] || { show; fail 'cleanup without a fault'; }
calls=$(grep -c . "$R/hit"); kept=0
for ((k=1; k<=calls; k++)); do
  cd "$R" && rm -rf "$R/ws" && cp -Rp "$R/ws.saved" "$R/ws" && cd "$WS" || exit 1; stale kept; : > "$R/hit"
  if F "$k" git fails "$QUESTIONS" kept --cleanup > "$R/p" 2>&1; then [[ ! -e $TREES/kept ]] && grep -q 'removed its worktree' "$R/p" && ! grep -q 'ls-remote\|fetch\|update-ref' "$R/hit" || { show; fail 'cleanup that did nothing'; }
  else kept=$((kept+1)); [[ -f $TREES/kept/context/repos/a-b/c/kept.md ]] && grep -q "$UNKNOWN" "$R/p" || { show; fail 'cleanup without a reason'; }; fi
done
[[ $kept -gt 5 ]] && ok 'a failed git call leaves the worktree where it is, with the reason' || fail "cleanup stopped only $kept times"

finish docs-command-faults 9
