#!/bin/bash
# gojo docs, part 3: what is on the branch besides the session's own docs.
# Teammates who push to the same branch or take its name, a host that does not answer,
# files that earlier commits touched.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/docs-command-lib.sh" || exit 1

# 1. Teammates on the same branch
start pair a-b/c; P=$TREES/pair/context/repos/a-b/c; printf 'one\ntwo\n' > "$P/a.md"; G docs finish pair --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'pair apply'; }
git clone -q -b shop "$SHOP" "$R/ci"; echo ci > "$R/ci/ci.yml"; commit "$R/ci" ci; git -C "$R/ci" push -q origin shop
mate pair; git -C "$R/m" merge -q --no-edit origin/shop > /dev/null; echo fix > "$R/m/context/repos/a-b/c/fix.md"; commit "$R/m" 'review fix'; git -C "$R/m" push -q
echo b > "$P/b.md"; G docs finish pair > "$R/p" 2>&1 && grep -q 'commit(s) of somebody else; --apply merges them' "$R/p" && ok 'the plan sees what a teammate pushed, without a git fetch' || { cat "$R/p"; fail 'behind plan'; }
theirs=$(tip pair); G docs finish pair --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'behind apply'; }
git -C "$SHOP" merge-base --is-ancestor "$theirs" pair && git -C "$SHOP" cat-file -e pair:context/repos/a-b/c/b.md && [[ -f $P/fix.md ]] && js "$FAKE/gh.json" 'const p=j.filter((x)=>x.headRefName==="pair");return p.length===1&&p[0].body.includes("b.md")&&!p[0].body.includes("ci.yml")' && ok '--apply merges it, keeps their commits and updates the same pull request' || { cat "$R/p"; fail 'merged teammate'; }
n=$(mutations); cp "$TASKS/pair.json" "$R/pair.json"; G docs finish pair > "$R/p" 2>&1 && grep -q 'everything is sent' "$R/p" && G docs finish pair --apply > "$R/p" 2>&1 && grep -q 'already sent' "$R/p" && cmp -s "$TASKS/pair.json" "$R/pair.json" && [[ $(mutations) == "$n" ]] && ok 'then everything is sent, and a second --apply does nothing' || { cat "$R/p"; fail 'quiet second apply'; }
mate pair; printf 'one\nTHEIRS\n' > "$R/m/context/repos/a-b/c/a.md"; commit "$R/m" theirs; git -C "$R/m" push -q; theirs=$(tip pair); printf 'one\nOURS\n' > "$P/a.md"
refuses "conflict.*edit context/repos/a-b/c/a.md in $TREES/pair.*then run gojo docs finish pair --apply again" G docs finish pair --apply && [[ $(tip pair) == "$theirs" ]] && grep -q OURS "$P/a.md" && ok 'a conflict names the file and the next step, and pushes nothing' || { cat "$R/out"; fail conflict; }
refuses 'not resolved: edit context/repos/a-b/c/a.md' G docs finish pair --apply && refuses 'not resolved' G docs finish pair && [[ $(tip pair) == "$theirs" ]] && ok 'an unresolved conflict is never sent' || fail 'unresolved sent'
printf 'one\nBOTH\n' > "$P/a.md"; G docs finish pair --apply > "$R/p" 2>&1 && [[ $(git -C "$SHOP" show pair:context/repos/a-b/c/a.md) == $'one\nBOTH' ]] && git -C "$SHOP" merge-base --is-ancestor "$theirs" pair && [[ -z $(git -C "$TREES/pair" status --porcelain) ]] && ok 'with the file edited, --apply finishes the merge and sends it' || { cat "$R/p"; fail 'resolved conflict'; }
mate pair; echo last > "$R/m/context/repos/a-b/c/last.md"; commit "$R/m" last; git -C "$R/m" push -q; merge_pr pair
G docs finish pair --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/pair && -z $(git -C "$WS" branch --list pair) ]] && ok 'a commit a teammate added right before the merge does not stop the cleanup' || { cat "$R/p"; fail 'cleanup after teammate'; }

# Merged with a teammate's commit before the last push: that push is in no merge
start late a-b/c; L=$TREES/late/context/repos/a-b/c; echo 1 > "$L/late1.md"; G docs finish late --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'late start'; }
mv "$R/bin/gh" "$R/bin/gh-real"; printf '#!/bin/sh\n"%s/bin/gh-real" "$@"; rc=$?\n[ "$2" = view ] && [ ! -e "$FAKE/merged" ] && { touch "$FAKE/merged"; bash "$FAKE/merge-late"; }\nexit $rc\n' "$R" > "$R/bin/gh"; chmod +x "$R/bin/gh"
{ declare -f merge_pr; echo "R='$R' SHOP='$SHOP' FAKE='$FAKE'; exec > /dev/null 2>&1; git clone -q -b late \"\$SHOP\" \"\$R/lm\"; echo t > \"\$R/lm/context/repos/a-b/c/t.md\"; git -C \"\$R/lm\" add -A; git -C \"\$R/lm\" commit -qm t; git -C \"\$R/lm\" push -q; merge_pr late; sleep 1.2"; } > "$FAKE/merge-late"
echo 2 > "$L/late2.md"; G docs finish late --apply > "$R/p" 2>&1; mv "$R/bin/gh-real" "$R/bin/gh"
[[ -e $FAKE/merged ]] && js "$FAKE/gh.json" 'return j.find((x)=>x.headRefName==="late").state==="MERGED"' && git -C "$SHOP" cat-file -e late:context/repos/a-b/c/late2.md && ! G docs finish late --cleanup > "$R/p" 2>&1 && [[ -f $L/late2.md ]] && ok 'docs pushed after the merge are not taken for merged' || { cat "$R/p"; fail 'late push cleaned up'; }
# A picture changed on both sides has no conflict markers
start pic a-b/c; PI=$TREES/pic/context/repos/a-b/c; printf 'PNG\0one' > "$PI/d.png"; echo d > "$PI/d.md"; G docs finish pic --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'pic start'; }
mate pic; printf 'PNG\0theirs' > "$R/m/context/repos/a-b/c/d.png"; commit "$R/m" pic; git -C "$R/m" push -q; printf 'PNG\0ours' > "$PI/d.png"
refuses 'd.png: Git could not combine both versions.*asks the user.*add -y' env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=merge.ff GIT_CONFIG_VALUE_0=only node "$B/gojo.mjs" docs finish pic --apply && theirs=$(tip pic) && refuses 'is not resolved: context/repos/a-b/c/d.png' G docs finish pic --apply && refuses 'is not resolved: context/repos/a-b/c/d.png' G docs finish pic && [[ $(tip pic) == "$theirs" ]] && ok 'a picture both sides changed stops every --apply until somebody decides, also with merge.ff=only' || { cat "$R/out"; fail 'picture conflict'; }
git -C "$TREES/pic" add -A; refuses 'is not resolved: context/repos/a-b/c/d.png.*add -y' G docs finish pic --apply && [[ $(tip pic) == "$theirs" ]] && ok 'git add is no decision about a picture' || { cat "$R/out"; fail 'staged picture'; }
G docs finish pic --apply -y > "$R/p" 2>&1 && grep -q 'd.png was changed on both sides; the version in the folder now is the one that is sent' "$R/p" && git -C "$SHOP" show pic:context/repos/a-b/c/d.png | cmp -s - "$PI/d.png" && ok '-y sends the version in the folder and says so' || { cat "$R/p"; fail 'picture as it is'; }
echo k > "$PI/gone.md"; G docs finish pic --apply > "$R/p" 2>&1; mate pic; printf 'PNG\0theirs2' > "$R/m/context/repos/a-b/c/d.png"; rm "$R/m/context/repos/a-b/c/gone.md"; commit "$R/m" again; git -C "$R/m" push -q; printf 'PNG\0ours2' > "$PI/d.png"; echo k2 > "$PI/gone.md"
refuses 'gone.md: changed here and deleted on origin; delete it to accept that' G docs finish pic --apply && take=$(sed -n 's/.*for theirs run \(git -C .* show .* > [^;]*\);.*/\1/p' "$R/out" | head -1) && [[ -n $take ]] && eval "$take" && git -C "$TREES/pic" add -A && refuses 'is not resolved: context/repos/a-b/c/gone.md' G docs finish pic --apply && rm "$PI/gone.md" && G docs finish pic --apply > "$R/p" 2>&1 && [[ $(git -C "$SHOP" show pic:context/repos/a-b/c/d.png | tr '\0' _) == PNG_theirs2 ]] && ! git -C "$SHOP" cat-file -e pic:context/repos/a-b/c/gone.md 2> /dev/null && ok 'the command it prints takes their picture; a file deleted there goes when it is deleted here' || { cat "$R/out" "$R/p"; fail 'their picture'; }
# Conflict markers in a file somebody staged, and in a doc that shows some
fence=$(printf 'How a conflict looks:\n```\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n```\n')
start mark a-b/c; MA=$TREES/mark/context/repos/a-b/c; echo one > "$MA/s.md"; printf '%s\nend\n' "$fence" > "$MA/show.md"; G docs finish mark --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'mark start'; }
mate mark; echo THEIRS > "$R/m/context/repos/a-b/c/s.md"; printf 'their title\n\n%s\nend\n' "$fence" > "$R/m/context/repos/a-b/c/show.md"; commit "$R/m" theirs; git -C "$R/m" push -q; theirs=$(tip mark); echo OURS > "$MA/s.md"; printf '%s\nend\nour end\n' "$fence" > "$MA/show.md"
refuses 'edit context/repos/a-b/c/s.md in' G docs finish mark --apply && git -C "$TREES/mark" add -A && refuses 'is not resolved: edit context/repos/a-b/c/s.md in' G docs finish mark --apply && refuses 'is not resolved: edit context/repos/a-b/c/s.md in' G docs finish mark --apply -y && [[ $(tip mark) == "$theirs" ]] && ok 'conflict markers are found in a file that somebody staged' || { cat "$R/out"; fail 'staged markers'; }
git -C "$TREES/mark" commit -qm 'by hand'; refuses 'context/repos/a-b/c/s.md: the lines with <<<<<<<' G docs finish mark --apply && [[ $(tip mark) == "$theirs" ]] && echo BOTH > "$MA/s.md" && G docs finish mark --apply > "$R/p" 2>&1 && git -C "$SHOP" show mark:context/repos/a-b/c/show.md | grep -q '^>>>>>>> other' && ok 'and in one that somebody committed; a doc that shows them in a code fence is sent' || { cat "$R/out" "$R/p"; fail 'committed markers'; }
# A teammate's file of another type in the context folder
mate mark; echo '{}' > "$R/m/context/repos/a-b/c/data.json"; commit "$R/m" data; git -C "$R/m" push -q; echo two > "$MA/two.md"
G docs finish mark --apply > "$R/p" 2>&1 && grep -q 'warning: context/repos/a-b/c/data.json: .*it is on origin/mark already' "$R/p" && git -C "$SHOP" cat-file -e mark:context/repos/a-b/c/two.md && echo '{"a":1}' > "$MA/data.json" && refuses 'data.json' G docs finish mark --apply && ok "a teammate's file of another type is a warning, until this session changes it" || { cat "$R/p" "$R/out"; fail 'file of another type'; }
git -C "$TREES/mark" checkout -q -- .
# The team branch changed the same doc
mate shop; mkdir -p "$R/m/context/repos/a-b/c"; echo team > "$R/m/context/repos/a-b/c/s.md"; commit "$R/m" team; git -C "$R/m" push -q
G docs finish mark > "$R/p" 2>&1 && grep -q 'shop on origin changed context/repos/a-b/c/s.md too, so the pull request has a conflict' "$R/p" && ok 'the plan says when the team branch changed the same doc' || { cat "$R/p"; fail 'conflict with the team branch'; }

# A second member
second_member
git -C "$SHOP" branch docs-shop-web shop
G2 docs shop/web --json > "$R/b.json" 2> "$R/err" && js "$R/b.json" 'return j.id==="docs-shop-web-2"' && ok 'a name on origin is seen from a clone of one branch' || { cat "$R/err"; fail 'single-branch name'; }
for n in idle clash; do G2 docs shop/api --name $n > "$R/b" 2>&1 || { cat "$R/b"; fail "bob $n"; }; start $n shop/api; echo "$n by Ann" > "$TREES/$n/context/repos/shop/api/ann.md"; G docs finish $n --apply > "$R/p" 2>&1 || { cat "$R/p"; fail "ann $n"; }; done
G2 docs finish idle > "$R/b" 2>&1 && ! grep -q 'pull request:' "$R/b" && G2 docs finish idle --cleanup > "$R/b" 2>&1 && [[ ! -e $W2/.worktrees/_workspace/idle ]] && ok "an empty session whose name somebody else took is removed; their pull request is not shown as its own" || { cat "$R/b"; fail 'foreign empty cleanup'; }
BD=$W2/.worktrees/_workspace/clash; echo bob > "$BD/context/repos/shop/api/bob.md"; ann=$(tip clash)
G2 docs finish clash > "$R/b" 2>&1 && ! grep -q 'pull request:' "$R/b" && grep -q 'pushed by somebody else; this session will use clash-2' "$R/b" && ok 'the plan says which branch it will use instead' || { cat "$R/b"; fail 'foreign plan'; }
G2 docs finish clash --apply > "$R/b" 2>&1 && grep -q 'is now clash-2' "$R/b" && [[ $(tip clash) == "$ann" ]] && js "$FAKE/gh.json" 'return ["clash","clash-2"].every((b)=>j.filter((x)=>x.headRefName===b).length===1)&&!j.find((x)=>x.headRefName==="clash").body.includes("bob.md")' && git -C "$SHOP" cat-file -e clash-2:context/repos/shop/api/bob.md && ok '--apply takes the next free branch and leaves theirs alone' || { cat "$R/b"; fail 'foreign apply'; }
G2 docs shop/api --name cutoff > "$R/b" 2>&1; echo c > "$W2/.worktrees/_workspace/cutoff/context/repos/shop/api/c.md"; git -C "$W2" branch -m cutoff cutoff-2
G2 docs finish cutoff > "$R/b" 2>&1 && ! grep -q BLOCKED "$R/b" && G2 docs finish cutoff --json 2> /dev/null > "$R/b.json" && js "$R/b.json" 'return j.ok&&j.task.branch==="cutoff-2"' && ok 'the plan follows a rename that was cut off' || { cat "$R/b"; fail 'cut-off rename'; }
n=$(mutations); before=$(tip clash-2); G2 docs finish clash > "$R/b" 2>&1 && grep -q 'everything is sent' "$R/b" && G2 docs finish clash --apply > "$R/b" 2>&1 && grep -q 'already sent' "$R/b" && [[ $(mutations) == "$n" && $(tip clash-2) == "$before" ]] && G2 docs shop/api --name clash > "$R/b" 2>&1 && grep -q 'branch clash-2' "$R/b" && ok 'a clone of one branch knows that everything is sent; the session keeps its name' || { cat "$R/b"; fail 'single-branch second apply'; }
start away shop/web; start away2 shop/web; echo x > "$TREES/away2/context/repos/shop/web/x.md"; H=$(git -C "$TREES/away2" rev-parse HEAD); mv "$SHOP" "$SHOP.away"
refuses 'its state is unknown' G docs finish away2 && refuses 'its state is unknown' G docs finish away2 --apply && [[ $(git -C "$TREES/away2" rev-parse HEAD) == "$H" ]] && G docs finish away --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/away ]] && ok 'when origin cannot be asked the state is unknown: nothing is committed or sent, and an empty session can still go' || { cat "$R/out" "$R/p"; fail offline; }
mv "$SHOP.away" "$SHOP"; rm "$TREES/away2/context/repos/shop/web/x.md"; G docs finish away2 --cleanup > /dev/null 2>&1

# 2. What earlier commits touched
start hist a-b/c; HI=$TREES/hist; echo k=v > "$HI/oops.env"; echo k=v > "$HI/context/oops.env"; echo d > "$HI/context/repos/a-b/c/d.md"; commit "$HI" oops; git -C "$HI" rm -q oops.env context/oops.env; git -C "$HI" commit -qm undo; bad=$(git -C "$HI" rev-parse --short=12 HEAD~1)
refuses "commit $bad touches context/oops.env, oops.env" G docs finish hist --apply && ! git -C "$SHOP" show-ref -q hist && ok 'a file outside the rules is not pushed because a later commit removed it' || { cat "$R/out"; fail 'stray commit pushed'; }
fix=$(sed -n 's/.*run yourself: \(git .*\); --apply then.*/\1/p' "$R/out" | head -1); [[ -n $fix ]] && eval "$fix" && G docs finish hist --apply > "$R/p" 2>&1 && [[ $(git -C "$SHOP" log --format= --name-only shop..hist | sort -u | grep -v '^$' | tr '\n' ' ') == 'context/repos/a-b/c/d.md ' ]] && ok 'the step it names sends the docs without those commits' || { cat "$R/p"; fail 'stray fix'; }

start hist2 a-b/c; HI=$TREES/hist2; echo d > "$HI/context/repos/a-b/c/d2.md"; G docs finish hist2 --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'hist2'; }
mate hist2; echo fix > "$R/m/context/repos/a-b/c/fix2.md"; commit "$R/m" fix; git -C "$R/m" push -q; echo k > "$HI/oops.env"; echo e > "$HI/context/repos/a-b/c/e2.md"; commit "$HI" oops; git -C "$HI" rm -q oops.env; git -C "$HI" commit -qm undo
refuses 'touches oops.env' G docs finish hist2 --apply; fix=$(sed -n 's/.*run yourself: \(git .*\); --apply then.*/\1/p' "$R/out" | head -1); [[ -n $fix ]] && eval "$fix" && G docs finish hist2 --apply > "$R/p" 2>&1 && git -C "$SHOP" cat-file -e hist2:context/repos/a-b/c/fix2.md && git -C "$SHOP" cat-file -e hist2:context/repos/a-b/c/e2.md && ok 'and it keeps what a teammate pushed in the meantime' || { cat "$R/p"; fail 'stray fix reverted a teammate'; }

start mix a-b/c; MI=$TREES/mix; echo a > "$MI/context/repos/a-b/c/mix.md"; G docs finish mix --apply > "$R/p" 2>&1 || { cat "$R/p"; fail 'mix'; }
mate shop; echo team > "$R/m/context/TEAM.md"; commit "$R/m" team; git -C "$R/m" push -q; git -C "$MI" fetch -q origin shop:refs/remotes/origin/shop; git -C "$MI" merge -q --no-edit origin/shop > /dev/null
echo k > "$MI/oops.env"; commit "$MI" oops; bad=$(git -C "$MI" rev-parse --short=12 HEAD); git -C "$MI" rm -q oops.env; git -C "$MI" commit -qm undo
refuses "commit $bad touches oops.env" G docs finish mix --apply && grep -q 'a person has to rebuild branch mix' "$R/out" && ! grep -q 'reset' "$R/out" && ok 'after a merge by hand no reset is advised: it would take the work of the team for this session' || { cat "$R/out"; fail 'stray commit after a merge'; }

# 3. Origin does not take the push
start hook a-b/c; echo h > "$TREES/hook/context/repos/a-b/c/h.md"
printf '#!/bin/sh\nprintf "\\033[31mpolicy: no push on Fridays\\033[0m\\007\\n" >&2\necho "see https://ann:hunter2pass@git.example.com/rules or use token=abcdef123456789" >&2\nexit 1\n' > "$SHOP/hooks/pre-receive"; chmod +x "$SHOP/hooks/pre-receive"
refuses 'could not be pushed' G docs finish hook --apply && grep -q 'policy: no push on Fridays' "$R/out" && grep -q 'pre-receive hook declined' "$R/out" && ! grep -q 'somebody pushed\|hunter2pass\|abcdef123456789' "$R/out" && ! LC_ALL=C grep -q "$(printf '[\033\007]')" "$R/out" && ok 'what a hook on origin says is shown, without control characters and credentials' || { cat -v "$R/out"; fail 'refused push'; }
rm "$SHOP/hooks/pre-receive"
real=$(command -v git); printf '#!/bin/sh\ncase " $* " in *" push "*) [ -e "$FAKE/raced" ] || { touch "$FAKE/raced"; "%s" clone -q -b hook "$ORIGIN" "$FAKE/r" 2> /dev/null || { "%s" clone -q -b shop "$ORIGIN" "$FAKE/r"; "%s" -C "$FAKE/r" switch -qc hook; }; echo r > "$FAKE/r/context/r.md"; "%s" -C "$FAKE/r" add -A; "%s" -C "$FAKE/r" commit -qm r; "%s" -C "$FAKE/r" push -q origin hook; };; esac\nexec "%s" "$@"\n' "$real" "$real" "$real" "$real" "$real" "$real" "$real" > "$R/bin/git"; chmod +x "$R/bin/git"
refuses 'somebody pushed to hook while the docs were being sent' G docs finish hook --apply && ok 'a push that came first is still named as that' || { cat "$R/out"; fail 'raced push'; }
rm "$R/bin/git"; hash -r

finish docs-command-team 29
