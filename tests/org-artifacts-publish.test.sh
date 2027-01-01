#!/bin/bash
# The organization's artifacts repository, part 2: gojo artifacts publish when
# others publish at the same time, conflicts, interruptions and refusals.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/org-artifacts-lib.sh" || exit 1

start_shop; start_platform

# ── races ───────────────────────────────────────────────────────────────────
echo "teammate '$ART' race 'echo r >> shop/race.html'" > "$R/hook"
echo racer > "$A/racer.html"
HOOK=$R/hook HOOK_AT=push G m1 "$H1/shop" artifacts publish -m racer > "$R/r1.log" 2>&1 || { say_log "$R/r1.log"; say_log "$R/hook.log"; fail 'publish that lost a race'; }
[ "$(git -C "$ART" log -2 --format=%s main | tr '\n' '|')" = 'artifacts(shop): racer|race|' ] && [ "$(cat "$A/race.html")" = r ] && ok "a push rejected by another member's commit succeeds on top of it, without force" || { say_log "$R/r1.log"; git -C "$ART" log --oneline -3 main; fail 'race'; }
before=$(git -C "$C1" rev-parse HEAD); echo late > "$A/late.html"; cp "$R/hook.ran" "$R/hook.always"
HOOK_ALWAYS=1 HOOK=$R/hook.always HOOK_AT=push G m1 "$H1/shop" artifacts publish > "$R/r2.log" 2>&1; rc=$?
[ $rc -ne 0 ] && grep -q 'same moment 4 times' "$R/r2.log" && [ "$(git -C "$C1" rev-parse HEAD)" = "$before" ] && [ "$(git -C "$C1" status --porcelain)" = '?? shop/late.html' ] && ok 'it gives up after three more tries and leaves everything as it was' || { say_log "$R/r2.log"; git -C "$C1" status --porcelain; fail 'retries'; }
G m1 "$H1/shop" artifacts publish > "$R/r3.log" 2>&1 || { say_log "$R/r3.log"; fail 'publish after giving up'; }

for n in 1 2 3; do
  echo "s$n" > "$A/both-$n.html"; echo "p$n" > "$H1/platform/artifacts/both-$n.html"
  G m1 "$H1/shop" artifacts publish > "$R/b1.log" 2>&1 & a=$!
  G m1 "$H1/platform" artifacts publish > "$R/b2.log" 2>&1 & b=$!
  wait $a; ra=$?; wait $b; rb=$?
  [ $ra -eq 0 ] && [ $rb -eq 0 ] || { say_log "$R/b1.log"; say_log "$R/b2.log"; fail 'two publishes at once'; }
  [ "$(at "$ART" shop/both-$n.html)" = "s$n" ] && [ "$(at "$ART" platform/both-$n.html)" = "p$n" ] || fail 'a publish was lost'
done
[ -z "$(git -C "$C1" status --porcelain)" ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'two workspaces of one machine publish at the same time' || { git -C "$C1" status; fail 'clone after concurrent publishes'; }

# A teammate adds a file that the other workspace here is just writing under the same name.
teammate "$ART" same-name 'echo theirs > platform/same.html'
echo ours > "$H1/platform/artifacts/same.html"; echo q > "$A/q.html"
G m1 "$H1/shop" artifacts publish > "$R/q1.log" 2>&1 || { say_log "$R/q1.log"; fail 'publish beside a file in the way'; }
[ "$(at "$ART" shop/q.html)" = q ] && [ "$(at "$ART" platform/same.html)" = theirs ] && [ "$(cat "$H1/platform/artifacts/same.html")" = ours ] && ok "a publish does not write over the other workspace's new file" || { say_log "$R/q1.log"; fail 'file of the other workspace overwritten'; }
G m1 "$H1/platform" artifacts publish > "$R/q2.log" 2>&1 && fail 'two different new files of one name were merged'; grep -q 'platform/same.html' "$R/q2.log" || { say_log "$R/q2.log"; fail 'add/add conflict'; }
rm "$H1/platform/artifacts/same.html"; G m1 "$H1/platform" artifacts publish > "$R/q3.log" 2>&1; [ "$(cat "$H1/platform/artifacts/same.html")" = theirs ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'its next publish reports the clash, and goes through once it is resolved' || { say_log "$R/q3.log"; fail 'after the clash'; }

# An edit made while the publish runs is neither published nor lost.
echo v1 > "$A/live.html"; rm -f "$R/hook.ran"; echo "echo v2 > '$A/live.html'" > "$R/hook"
HOOK=$R/hook HOOK_AT=commit-tree G m1 "$H1/shop" artifacts publish > "$R/e1.log" 2>&1 || { say_log "$R/e1.log"; fail 'publish during an edit'; }
[ -f "$R/hook.ran" ] && [ "$(at "$ART" shop/live.html)" = v1 ] && [ "$(cat "$A/live.html")" = v2 ] && [ "$(git -C "$C1" status --porcelain)" = ' M shop/live.html' ] && ok 'a file edited during the publish keeps the edit for the next one' || { say_log "$R/e1.log"; git -C "$C1" status --porcelain; fail 'edit during publish'; }
G m1 "$H1/shop" artifacts publish > /dev/null 2>&1; [ "$(at "$ART" shop/live.html)" = v2 ] || fail 'publish of the later edit'

# ── conflicts ───────────────────────────────────────────────────────────────
printf 'a\nb\nc\nd\ne\n' > "$A/merge.md"; G m1 "$H1/shop" artifacts publish > /dev/null 2>&1 || fail 'merge fixture'
teammate "$ART" top 'printf "A\nb\nc\nd\ne\n" > shop/merge.md'
printf 'a\nb\nc\nd\nE\n' > "$A/merge.md"
G m1 "$H1/shop" artifacts publish > "$R/c1.log" 2>&1
[ "$(at "$ART" shop/merge.md | tr '\n' ' ')" = 'A b c d E ' ] && [ "$(tr '\n' ' ' < "$A/merge.md")" = 'A b c d E ' ] && ok 'changes to different lines of one file are merged' || { say_log "$R/c1.log"; fail 'merge'; }
teammate "$ART" theirs 'echo theirs > shop/merge.md; echo extra > shop/extra.html'
echo ours > "$A/merge.md"; echo new > "$A/new.html"; rm "$A/two.html"
state() { (cd "$C1" && find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 shasum; git rev-parse HEAD; git status --porcelain; git ls-files -s); }
state > "$R/before"; t=$(tip "$ART")
G m1 "$H1/shop" artifacts publish > "$R/c2.log" 2>&1 && fail 'a conflict was published'
state > "$R/after"
cmp -s "$R/before" "$R/after" && [ "$(tip "$ART")" = "$t" ] && grep -q 'shop/merge.md' "$R/c2.log" && ! grep -q 'shop/new.html' "$R/c2.log" && ok 'a conflict publishes nothing, names the file and leaves files, index and commit exactly as they were' || { say_log "$R/c2.log"; diff "$R/before" "$R/after"; fail 'conflict'; }
cmd=$(sed -n 's/^  gojo \(artifacts take .*\)$/\1/p' "$R/c2.log"); [ -n "$cmd" ] || { say_log "$R/c2.log"; fail 'no command in the message'; }
bash_hook() { node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:process.argv[2]},session_id:"s",cwd:process.argv[1]}))' "$1" "$2" | (cd "$1" && on m1 node "$SOURCE/gojo.mjs" hook pre-tool-use) 2>&1; }
bash_hook "$H1/shop" "git -C $C1 checkout origin/main -- shop/merge.md" | grep -q '"deny"' && [ -z "$(bash_hook "$H1/shop" "gojo $cmd")" ] && ok 'an agent may run the command that the message gives' || { bash_hook "$H1/shop" "gojo $cmd"; fail 'guard and the way out'; }
eval "G m1 '$H1/shop' $cmd" > "$R/c2b.log" 2>&1; kept=$(sed -n 's/^.*yours is kept at \(.*\)$/\1/p' "$R/c2b.log")
[ "$(cat "$A/merge.md")" = theirs ] && [ -n "$kept" ] && [ "$(cat "$kept")" = ours ] && [ "$(cat "$A/new.html")" = new ] && [ ! -e "$A/two.html" ] && ok "it takes the team's version, keeps a copy of the other one and touches nothing else" || { say_log "$R/c2b.log"; fail 'take'; }
echo 'theirs and ours' > "$A/merge.md"
G m1 "$H1/shop" artifacts publish > "$R/c3.log" 2>&1
[ "$(at "$ART" shop/merge.md | tr '\n' ' ')" = 'theirs and ours ' ] && [ -z "$(at "$ART" shop/two.html)" ] && [ "$(at "$ART" shop/extra.html)" = extra ] && [ "$(at "$ART" shop/new.html)" = new ] && ok 'the command in the message resolves it, and the next publish goes through' || { say_log "$R/c3.log"; fail 'resolution'; }

# A teammate deletes a file that has changes here: another way out.
teammate "$ART" gone 'git rm -q shop/extra.html'; echo edit >> "$A/extra.html"
G m1 "$H1/shop" artifacts publish > "$R/c4.log" 2>&1 && fail 'an edit of a deleted file was published'
grep -q 'deleted or moved 1 file' "$R/c4.log" && ! grep -q 'artifacts take' "$R/c4.log" || { say_log "$R/c4.log"; fail 'text for a deleted file'; }
mv "$A/extra.html" "$A/extra-mine.html"; G m1 "$H1/shop" artifacts publish > "$R/c5.log" 2>&1; [ -n "$(at "$ART" shop/extra-mine.html)" ] && [ -z "$(at "$ART" shop/extra.html)" ] && ok 'a file the team deleted can be published under another name' || { say_log "$R/c5.log"; fail 'modify/delete'; }

# Every name for a file works; a wrong one, or one that Git does not allow, changes nothing.
teammate "$ART" taken 'mkdir shop/sub; echo t1 > shop/sub/a.html; echo t2 > "shop/sub/b c.html"'
mkdir "$A/sub"; echo mine > "$A/sub/a.html"; (cd "$A/sub" && on m1 node "$SOURCE/gojo.mjs" artifacts take a.html) > "$R/k1.log" 2>&1; [ "$(cat "$A/sub/a.html")" = t1 ] && [ ! -e "$A/sub/b c.html" ] || { say_log "$R/k1.log"; fail 'take: a name from here'; }
echo mine > "$A/sub/a.html"; G m1 "$H1/shop" artifacts take sub > "$R/k2.log" 2>&1; [ "$(cat "$A/sub/a.html" "$A/sub/b c.html" | tr '\n' ' ')" = 't1 t2 ' ] && ok 'take knows a file by its path from here, in the repository and in the folder, and takes folders' || { say_log "$R/k2.log"; fail 'take: a folder'; }
state > "$R/before"; for name in nowhere.html ../plan.html "$H1/shop/domain.json" platform; do G m1 "$H1/shop" artifacts take "$name" > "$R/k3.log" 2>&1 && fail "took $name"; grep -q 'nothing was changed: the team has no' "$R/k3.log" || { say_log "$R/k3.log"; fail "text for $name"; }; done
state > "$R/after"; cmp -s "$R/before" "$R/after" && ok 'a name outside the folder is refused' || fail 'take: outside'
G m1 "$H1/shop" artifacts publish > /dev/null 2>&1; rm -r "$A"/*; refused 'an empty folder says how to get the files back' 'To get them back: gojo artifacts take shop$'
G m1 "$H1/shop" artifacts take shop > "$R/k4.log" 2>&1; G m1 "$H1/shop" artifacts publish > "$R/k5.log" 2>&1; grep -q 'nothing to publish' "$R/k5.log" && [ "$(cat "$A/sub/b c.html")" = t2 ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'and that works' || { say_log "$R/k4.log"; say_log "$R/k5.log"; fail 'take everything'; }

# ── the branch was rewritten: something was taken out of its history ────────
rewrite() { "$REAL_GIT" -C "$ART" update-ref refs/heads/main "$1"; }   # what a force push does
UPD() { G m1 "$H1/shop" autoupdate run; }
good=$(tip "$ART"); teammate "$ART" oops 'echo names > shop/customers.csv'; UPD; [ -f "$A/customers.csv" ] || fail 'purge fixture'
rewrite "$good"; teammate "$ART" onward 'echo on > shop/onward.html'; echo page > "$A/page.html"
G m1 "$H1/shop" artifacts publish > "$R/v1.log" 2>&1
[ -z "$(at "$ART" shop/customers.csv)" ] && [ "$(at "$ART" shop/page.html)" = page ] && [ ! -e "$A/customers.csv" ] && [ "$(cat "$A/onward.html")" = on ] && grep -q 'main was rewritten' "$R/v1.log" && ok 'a file purged by a force push is not published again, and goes here too' || { say_log "$R/v1.log"; git -C "$ART" show --stat main; fail 'purged file'; }
G m1 "$H1/shop" artifacts publish > "$R/v2.log" 2>&1; ! grep -q rewritten "$R/v2.log" && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'that is said once' || { say_log "$R/v2.log"; fail 'still rewritten'; }
good=$(tip "$ART"); teammate "$ART" oops2 'echo names > shop/customers.csv; echo changed >> shop/page.html'; UPD
rewrite "$good"; UPD; [ ! -e "$A/customers.csv" ] && [ "$(cat "$A/page.html")" = page ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$good" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'a background update follows a rewritten branch' || { git -C "$C1" status --short; git -C "$C1" log --oneline -3; fail 'update after a rewrite'; }
teammate "$ART" oops3 'echo names > shop/customers.csv'; UPD; echo more >> "$A/customers.csv"; rewrite "$good"
refused 'a purged file that was changed here is a conflict that names it' '^  - shop/customers.csv'
[ "$(tail -1 "$A/customers.csv")" = more ] || fail 'the changed file was touched'; rm "$A/customers.csv"
G m1 "$H1/shop" artifacts publish > "$R/v3.log" 2>&1; grep -q 'nothing to publish' "$R/v3.log" && [ -z "$(git -C "$C1" status --porcelain)" ] || { say_log "$R/v3.log"; fail 'after the purge conflict'; }
# This workspace published the file itself, while another one keeps the clone from moving.
echo ours > "$H1/platform/artifacts/plan.html"; teammate "$ART" plan 'echo theirs > platform/plan.html'; good=$(tip "$ART")
echo names > "$A/customers.csv"; G m1 "$H1/shop" artifacts publish > "$R/v4.log" 2>&1; grep -q 'not all here yet' "$R/v4.log" && [ -n "$(at "$ART" shop/customers.csv)" ] || { say_log "$R/v4.log"; fail 'the clone was not held back'; }
rewrite "$good"; echo page2 > "$A/page.html"; G m1 "$H1/shop" artifacts publish > "$R/v5.log" 2>&1
[ -z "$(at "$ART" shop/customers.csv)" ] && [ "$(at "$ART" shop/page.html)" = page2 ] && [ ! -e "$A/customers.csv" ] && [ "$(cat "$H1/platform/artifacts/plan.html")" = ours ] && ok 'also when this workspace published it and the clone could not move since' || { say_log "$R/v5.log"; git -C "$ART" show --stat main; fail 'purge of an own file'; }
git -C "$C1" show origin/main:platform/plan.html > "$H1/platform/artifacts/plan.html"; G m1 "$H1/platform" artifacts publish > "$R/v6.log" 2>&1; [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] || { say_log "$R/v6.log"; git -C "$C1" status --short; fail 'after the rewrites'; }

# Nobody checks the names in a commit that somebody builds by hand.
good=$(tip "$ART"); (cd "$ART" && o=$(echo bad | "$REAL_GIT" hash-object -w --stdin) && t=$(printf "100644 blob $o\tconfig\n" | "$REAL_GIT" mktree) && s=$({ "$REAL_GIT" ls-tree main:shop; printf "040000 tree $t\t.git\n"; } | "$REAL_GIT" mktree) \
  && r=$({ "$REAL_GIT" ls-tree main | grep -v '	shop$'; printf "040000 tree $s\tshop\n"; } | "$REAL_GIT" mktree) && "$REAL_GIT" update-ref refs/heads/main "$("$REAL_GIT" commit-tree "$r" -p main -m hostile)") || fail 'hostile commit'
G m1 "$H1/shop" artifacts take shop > "$R/k6.log" 2>&1 && fail 'took a hostile tree'; grep -A1 'Git does not allow these names' "$R/k6.log" | grep -q 'shop/.git/config' && [ ! -e "$C1/shop/.git" ] && ok 'take never writes a name that Git does not allow' || { say_log "$R/k6.log"; fail 'hostile name'; }
rewrite "$good"; UPD; [ "$(git -C "$C1" rev-parse HEAD)" = "$good" ] && [ -z "$(git -C "$C1" status --porcelain)" ] || { git -C "$C1" status --short; fail 'after the hostile commit'; }

# ── a file that a teammate brings back ──────────────────────────────────────
# platform keeps the clone from moving, so shop's files are newer than its commit.
echo ours > "$H1/platform/artifacts/plan.html"; teammate "$ART" plan3 'echo theirs3 > platform/plan.html'
rm "$A/more.html"; echo b > "$A/back.html"; echo c >> "$A/report.html"; G m1 "$H1/shop" artifacts publish > "$R/t1.log" 2>&1
grep -q 'not all here yet: platform/plan.html is in the way in .*; publish it from its own workspace, or move it aside, then run gojo sync' "$R/t1.log" && grep -q 'published shop/: 1 file added, 1 changed, 1 deleted; commit' "$R/t1.log" && grep -A1 'deleted for everyone' "$R/t1.log" | grep -q -- '- shop/more.html$' && ok 'publish says how many files are added, changed and deleted, and names the deleted ones' || { say_log "$R/t1.log"; fail 'counts'; }
teammate "$ART" restore 'echo restored > shop/more.html'; echo 1 > "$A/t1.html"; G m1 "$H1/shop" artifacts publish > "$R/t2.log" 2>&1
[ "$(at "$ART" shop/more.html)" = restored ] && [ "$(at "$ART" shop/t1.html)" = 1 ] && [ "$(cat "$A/more.html")" = restored ] && ok 'a file that a teammate restored is not deleted again' || { say_log "$R/t2.log"; git -C "$ART" show --stat main; fail 'restored file'; }
rm "$A/more.html"; G m1 "$H1/shop" artifacts publish > "$R/t3.log" 2>&1; [ -z "$(at "$ART" shop/more.html)" ] && grep -q '1 deleted' "$R/t3.log" && ok 'unless it is deleted here once more' || { say_log "$R/t3.log"; fail 'second deletion'; }
git -C "$C1" show origin/main:platform/plan.html > "$H1/platform/artifacts/plan.html"; G m1 "$H1/platform" artifacts publish > "$R/t4.log" 2>&1; [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] || { say_log "$R/t4.log"; git -C "$C1" status --short; fail 'after the restored file'; }

# ── names that are one file on macOS and Windows ────────────────────────────
# plumb <message> <"mode oid<TAB>path" lines>: a commit from a computer that can have any name (oid 0: remove).
plumb() { (export GIT_INDEX_FILE=$R/plumb.index; cd "$ART" && "$REAL_GIT" read-tree main && printf "$2" | "$REAL_GIT" update-index --index-info && "$REAL_GIT" update-ref refs/heads/main "$("$REAL_GIT" commit-tree "$("$REAL_GIT" write-tree)" -p main -m "$1")") || fail "plumb: $1"; }
blob() { echo "$1" | "$REAL_GIT" -C "$ART" hash-object -w --stdin; }
NO=0000000000000000000000000000000000000000; NFC=$(printf 'caf\303\251'); NFD=$(printf 'cafe\314\201')
teammate "$ART" names 'echo t > shop/names.html; mkdir shop/Charts; echo t > shop/Charts/a.html'; plumb accent "100644 $(blob theirs)\tshop/$NFD-1.html\n"
echo mine > "$A/Names.html"; refused 'a name that differs only in letter case is refused, and both are named' '^  - shop/Names.html and shop/names.html'; rm "$A/Names.html"
mkdir "$A/charts"; echo mine > "$A/charts/b.html"; refused 'and so is a folder' '^  - shop/Charts and shop/charts'; rm -r "$A/charts"
echo mine > "$A/$NFC-1.html"; refused 'and a name whose accent is written differently' "^  - shop/caf.*-1.html and shop/caf.*-1.html"; rm "$A/$NFC-1.html"
echo x > "$A/two
lines.html"; refused 'a line break in a name is refused' '^  - shop/two[?]lines.html'; rm "$A/two
lines.html"
UPD; [ "$(cat "$A/$NFD-1.html")" = theirs ] || fail 'accent did not arrive'; plumb next "100644 $(blob n)\tshop/next.html\n"; UPD   # not teammate: plain Git on macOS would add the accent a second time
[ -f "$A/next.html" ] && ok 'a file that Linux named with a separate accent does not stop the updates' || { git -C "$C1" status --short; fail 'accent stops updates'; }
echo edited > "$A/$NFD-1.html"; G m1 "$H1/shop" artifacts publish > "$R/n1.log" 2>&1; [ "$(at "$ART" "shop/$NFD-1.html")" = edited ] && [ -z "$(at "$ART" "shop/$NFC-1.html")" ] && ok 'nor is it published a second time' || { say_log "$R/n1.log"; git -C "$ART" ls-tree -r --name-only main; fail 'accent published twice'; }
# A new spelling of a file that is there: Git does not see it where the disk ignores case.
teammate "$ART" spelled 'echo s1 > shop/spelled.html; echo s2 > shop/both.html'; UPD; [ -f "$A/both.html" ] || fail 'spelling fixture'
mv "$A/spelled.html" "$A/Spelled.html"; G m1 "$H1/shop" artifacts publish > "$R/sp1.log" 2>&1
names() { git -C "$ART" ls-tree -r --name-only main shop | grep -i "^shop/$1" | tr '\n' ' '; }
[ "$(names spelled)" = 'shop/Spelled.html ' ] && [ "$(ls "$A" | grep -i '^spelled')" = Spelled.html ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'a rename in letter case only reaches the team' || { say_log "$R/sp1.log"; git -C "$ART" show --stat main; fail 'case rename'; }
[ ! -d "$R/rewriteprobe" ] || fail 'probe name taken'; mkdir "$R/RewriteProbe"
if [ -d "$R/rewriteprobe" ]; then
  grep -q '0 files added, 0 changed, 0 deleted' "$R/sp1.log" && grep -q -- '- shop/spelled.html -> shop/Spelled.html' "$R/sp1.log" || { say_log "$R/sp1.log"; fail 'the rename is not named'; }
  teammate "$ART" both 'echo s3 > shop/both.html'; mv "$A/both.html" "$A/Both.html"; G m1 "$H1/shop" artifacts publish > "$R/sp2.log" 2>&1
  [ "$(names both.html)" = 'shop/Both.html ' ] && [ "$(at "$ART" shop/Both.html)$(cat "$A/Both.html")" = s3s3 ] && ok "and keeps what a teammate wrote into the file meanwhile" || { say_log "$R/sp2.log"; git -C "$ART" show --stat main; fail 'case rename and a change'; }
else ok 'and keeps what a teammate wrote into the file meanwhile # skipped: this disk tells upper and lower case apart'; fi
# What stays behind, and what never goes out.
echo '*.log' > "$A/.gitignore"; echo l > "$A/run.log"; echo i > "$A/.DS_Store"; G m1 "$H1/shop" artifacts publish > "$R/ig.log" 2>&1
grep -A1 'not published, because Git ignores this file' "$R/ig.log" | grep -q -- '- shop/run.log$' && ! grep -q DS_Store "$R/ig.log" && ok 'publish names the files that Git ignores' || { say_log "$R/ig.log"; fail 'ignored files not named'; }
rm "$A/run.log" "$A/.gitignore"; mkdir -p "$A/demo/.claude"; echo '{}' > "$A/demo/.claude/settings.json"; refused 'a .claude folder is not published' '^  - shop/demo/.claude/settings.json'; rm -r "$A/demo"
teammate "$ART" agentfiles 'mkdir shop/.claude; echo "{}" > shop/.claude/settings.json'; echo a > "$A/beside.html"; G m1 "$H1/shop" artifacts publish > "$R/ag.log" 2>&1; [ "$(at "$ART" shop/beside.html)" = a ] && ok 'one that is in the repository already does not stop the others' || { say_log "$R/ag.log"; fail '.claude in the repository'; }
# A pair that is in the repository already.
echo one > "$A/pair.html"; echo one > "$A/edited.html"; G m1 "$H1/shop" artifacts publish > /dev/null 2>&1 || fail 'pair fixture'
mkdir "$R/CaseProbe2"
if [ -d "$R/caseprobe2" ]; then
  plumb pairs "100644 $(blob upper)\tshop/Pair.html\n100644 $(blob top)\tREADME\n100644 $(blob top2)\treadme\n100644 $(blob z)\tshop/zz-pair.html\n"
  UPD; [ -f "$A/zz-pair.html" ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ ! -e "$A/pair.html" ] && [ ! -e "$C1/README" ] && ok 'a pair in the repository is left out, and everything else arrives' || { git -C "$C1" status --short; ls "$A"; fail 'pair stops updates'; }
  sync m1 "$H1/shop" > "$R/n2.log" 2>&1; grep -q 'leaves these files out' "$R/n2.log" && grep -q -- '- shop/Pair.html and shop/pair.html' "$R/n2.log" && ok 'sync names the pair' || { say_log "$R/n2.log"; fail 'pair not named'; }
  plumb pairs2 "100644 $(blob upper)\tshop/Edited.html\n100644 $(blob later)\tshop/later-pair.html\n"; echo 'my edit' > "$A/edited.html"; echo o > "$A/other.html"
  G m1 "$H1/shop" artifacts publish > "$R/n3.log" 2>&1 || { say_log "$R/n3.log"; fail 'publish next to a pair'; }
  [ "$(at "$ART" shop/Pair.html)$(at "$ART" shop/pair.html)$(at "$ART" shop/Edited.html)$(at "$ART" shop/edited.html)" = upperoneupperone ] && [ "$(at "$ART" shop/other.html)" = o ] && [ "$(cat "$A/edited.html")" = 'my edit' ] && [ "$(cat "$A/later-pair.html")" = later ] && grep -q -- '- shop/Edited.html and shop/edited.html' "$R/n3.log" && ok 'an unrelated publish keeps both files of a pair, and a changed one here' || { say_log "$R/n3.log"; git -C "$ART" show --stat main; fail 'pair changed by a publish'; }
  teammate_ok() { UPD; [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ]; }
  plumb after-pair "100644 $(blob x)\tshop/after-pair.html\n"; teammate_ok && [ -f "$A/after-pair.html" ] && ok 'the changed file does not stop later updates' || { git -C "$C1" status --short; fail 'updates after a pair'; }
  plumb solved1 "0 $NO\tshop/Pair.html\n"; echo o2 > "$A/other.html"; G m1 "$H1/shop" artifacts publish > "$R/n5.log" 2>&1
  [ "$(at "$ART" shop/pair.html)" = one ] && [ "$(at "$ART" shop/other.html)" = o2 ] && [ "$(cat "$A/pair.html")" = one ] && ok 'when a pair is gone, the file that was left out is not taken for deleted' || { say_log "$R/n5.log"; git -C "$ART" show --stat main; fail 'left out file deleted'; }
  plumb solved "0 $NO\tshop/Edited.html\n0 $NO\tREADME\n100644 $(blob two)\tshop/edited.html\n"
  refused 'and one that was changed here is a conflict, not a silent overwrite' '^  - shop/edited.html'
  rm "$A/edited.html"; teammate_ok && [ "$(cat "$A/edited.html")" = two ] && [ "$(cat "$A/pair.html")" = one ] && [ "$(cat "$C1/readme")" = top2 ] && [ -z "$(git -C "$C1" status --porcelain | grep -v caf)" ] && ok 'and then all files are here again' || { git -C "$C1" status --short; fail 'after the pair'; }
  plumb top "100644 $(blob top)\tREADME\n"; ORG=acme workspace m3 "$H3/acme/shop" "$SHOP_SSH" "$URL"; sync m3 "$H3/acme/shop" > "$R/n4.log" 2>&1; [ -z "$(git -C "$H3/acme/artifacts" status --porcelain | grep -v 'D  \|caf')" ] && grep -q 'README and readme' "$R/n4.log" && ok 'a new clone leaves a pair out too' || { say_log "$R/n4.log"; git -C "$H3/acme/artifacts" status --short; fail 'new clone with a pair'; }
  plumb top2 "0 $NO\tREADME\n"
else
  for n in 1 2 3 4 5 6 7 8; do ok "a pair in the repository, $n # skipped: this disk tells upper and lower case apart"; done
fi
UPD; plumb no-accent "0 $NO\tshop/$NFD-1.html\n"; UPD; [ -z "$(git -C "$C1" status --porcelain)" ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] || { git -C "$C1" status --short; fail 'after the names'; }

# Trouble after the push does not make it a failure; a push nobody can confirm is not called one.
teammate "$ART" beside 'echo beside > shop/beside.html'; echo after > "$A/after.html"
echo 'touch "$R/m1/home/gojo/acme/artifacts/.git/index.lock"' > "$R/hook"
HOOK=$R/hook HOOK_AT=-n G m1 "$H1/shop" artifacts publish > "$R/i1.log" 2>&1; rc=$?; rm -f "$C1/.git/index.lock"
[ $rc -eq 0 ] && grep -q 'published shop/' "$R/i1.log" && grep -q 'not all here yet' "$R/i1.log" && [ "$(at "$ART" shop/after.html)" = after ] && ok 'when the clone cannot move after the push, the publish still counts' || { say_log "$R/i1.log"; fail 'trouble after the push'; }
G m1 "$H1/shop" artifacts publish > "$R/i2.log" 2>&1; [ "$(cat "$A/beside.html")" = beside ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'and the next one brings the rest' || { say_log "$R/i2.log"; git -C "$C1" status; fail 'after the trouble'; }
echo cutoff > "$A/cutoff.html"; echo 'mv "$R/art.git" "$R/art-away.git"' > "$R/hook"
HOOK=$R/hook HOOK_AT=push G m1 "$H1/shop" artifacts publish > "$R/i3.log" 2>&1; rc=$?; mv "$R/art-away.git" "$ART"
[ $rc -ne 0 ] && grep -q 'cannot tell whether it arrived' "$R/i3.log" && ! grep -q 'nothing was published' "$R/i3.log" && [ "$(cat "$A/cutoff.html")" = cutoff ] && ok 'a push that was cut off is reported as that' || { say_log "$R/i3.log"; fail 'cut off'; }
G m1 "$H1/shop" artifacts publish > "$R/i4.log" 2>&1; [ "$(at "$ART" shop/cutoff.html)" = cutoff ] && [ -z "$(git -C "$C1" status --porcelain)" ] || { say_log "$R/i4.log"; fail 'publish after the cut'; }

# Commits made by hand in the clone (or left by something else) are published.
echo hand > "$A/hand.html"; git -C "$C1" add shop/hand.html && git -C "$C1" commit -qm 'by hand' || fail 'manual commit'
G m1 "$H1/shop" artifacts publish > "$R/h1.log" 2>&1
[ "$(at "$ART" shop/hand.html)" = hand ] && [ "$(git -C "$ART" log -1 --format=%s main)" = 'artifacts(shop): by hand' ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'a local commit that was never pushed is picked up' || { say_log "$R/h1.log"; git -C "$ART" log --oneline -2 main; fail 'local commit'; }
# gojo is killed right after the push: the next run finds everything published.
echo cut > "$A/cut.html"
echo 'kill -9 $(ps -o ppid= -p $PPID) $PPID' > "$R/hook"   # gojo, and the git it was starting
HOOK=$R/hook HOOK_AT='gojo artifacts publish' G m1 "$H1/shop" artifacts publish > "$R/k1.log" 2>&1
[ "$(at "$ART" shop/cut.html)" = cut ] && [ "$(git -C "$C1" rev-parse HEAD)" != "$(tip "$ART")" ] || { say_log "$R/k1.log"; say_log "$R/hook.log"; fail 'the interruption did not happen after the push'; }
G m1 "$H1/shop" artifacts publish > "$R/k2.log" 2>&1; grep -q 'nothing to publish' "$R/k2.log" && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'an interrupted publish is completed by the next one' || { say_log "$R/k2.log"; git -C "$C1" status; fail 'interrupted publish'; }

# ── what is refused ─────────────────────────────────────────────────────────
token=ghp_$(printf 'a1B2c3D4e5F6%.0s' 1 2 3); echo "<p>$token</p>" > "$A/secret.html"
refused 'a file with a token is refused' 'shop/secret.html:1'
! grep -q "$token" "$R/x.log" && ok 'the finding is masked' || fail 'the token was printed'
rm "$A/secret.html"; echo x > "$A/.env"; refused 'an environment file is refused by its name' 'shop/.env'; rm "$A/.env"
echo ok > "$A/fine.html"; t=$(tip "$ART"); G m1 "$H1/shop" artifacts publish -m "$token" > "$R/x.log" 2>&1; rc=$?
[ $rc -ne 0 ] && ! grep -q "$token" "$R/x.log" && [ "$(tip "$ART")" = "$t" ] && ok 'a token in the message is refused too' || { say_log "$R/x.log"; fail 'secret message'; }
ln -s /etc/hosts "$A/link.html"; refused 'a symbolic link is refused' 'symbolic links are not shared'; rm "$A/link.html"
"$REAL_GIT" init -q "$A/nested"; echo x > "$A/nested/f"; refused 'a repository without a commit inside the folder is refused' 'Git repository'
git -C "$A/nested" add f; git -C "$A/nested" commit -qm x; refused 'and so is one with commits' 'Git repository'; rm -rf "$A/nested"
edit "$H1/shop/domain.json" 'd.artifacts={maxFileMiB:1}'
head -c 1100000 /dev/zero > "$A/big.bin"; refused 'a file over artifacts.maxFileMiB is refused' 'larger than 1 MiB'; grep -q shop/big.bin "$R/x.log" || fail 'the large file is not named'
git -C "$C1" add shop/big.bin; refused 'also when it is staged' 'larger than 1 MiB'; git -C "$C1" rm -q --cached shop/big.bin; rm "$A/big.bin"
edit "$H1/shop/domain.json" 'd.artifacts={maxFileMiB:501}'; refused 'the limit cannot be larger than what the secret scan can read' 'from 1 to 500'; edit "$H1/shop/domain.json" 'd.artifacts={maxFileMiB:1}'
mv "$C1/shop" "$R/kept"; mkdir "$C1/shop"; refused 'an empty folder does not delete what the team has' 'would delete'
rmdir "$C1/shop"; mv "$R/kept" "$C1/shop"; [ "$(git -C "$C1" status --porcelain)" = '?? shop/fine.html' ] || { git -C "$C1" status --porcelain; fail 'state after refusals'; }
# A filter (as Git LFS is) shows the checks something else than the file.
on m1 git config --global filter.hide.clean "sh -c 'cat > /dev/null; echo pointer'"; on m1 git config --global filter.hide.smudge cat
teammate "$ART" attributes 'echo "*.hid filter=hide" > shop/.gitattributes'; mv "$A/fine.html" "$R/fine.html"; G m1 "$H1/shop" autoupdate run; mv "$R/fine.html" "$A/fine.html"; [ -f "$A/.gitattributes" ] || fail 'attributes did not arrive'
echo "$token" > "$A/token.hid"; refused 'a file that a Git filter replaces is refused, and the filter is named' '^  - shop/token.hid .filter=hide.'; rm "$A/token.hid"
teammate "$ART" no-attributes 'git rm -q shop/.gitattributes'; mv "$A/fine.html" "$R/fine.html"; G m1 "$H1/shop" autoupdate run; mv "$R/fine.html" "$A/fine.html"
printf '#!/bin/sh\necho "policy: main is protected" >&2\nexit 1\n' > "$ART/hooks/pre-receive"; chmod +x "$ART/hooks/pre-receive"
refused "a server's refusal is shown and not retried" 'main is protected'; rm "$ART/hooks/pre-receive"
git -C "$H1/shop" remote remove origin; refused 'a workspace without an origin cannot claim' 'no origin'; git -C "$H1/shop" remote add origin "$SHOP_SSH"
G m1 "$H1/shop" artifacts publish > "$R/x.log" 2>&1 || { say_log "$R/x.log"; fail 'publish after the refusals'; }

# ── files that arrived only in part ─────────────────────────────────────────
# Killed, or no room, while files arrive: the part that is here must never be
# taken for an edit, because the next publish would send it to everyone.
lines() { wc -l < "$1" 2>/dev/null | tr -d ' '; }
all_quiet() { [ -z "$(git -C "$C1" status --porcelain)" ] && [ ! -e "$C1/.git/gojo-moving.json" ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ]; }
UPD; all_quiet || { git -C "$C1" status --short; fail 'before the interruptions'; }

# The first checkout, on a new machine.
teammate "$ART" large 'long 20000 shop/large.csv end; for i in 1 2 3 4 5 6; do echo $i > "shop/z$i.html"; done'
workspace m2 "$H2/shop" "$SHOP_SSH" "$URL"
cut_off set m2 "$H2/shop" sync --no-plugins --no-mcp --update-lock
[ "$(lines "$C2/shop/large.csv")" -lt 20001 ] || fail 'the first checkout was not cut off'
git -C "$C2" status > /dev/null 2>&1   # somebody has a look, which may refresh the index
sync m2 "$H2/shop" > "$R/w1.log" 2>&1; grep -q 'was interrupted.*index.lock.*delete' "$R/w1.log" && [ -e "$C2/.git/index.lock" ] && ok 'sync names the lock files a killed Git left, and does not delete them' || { say_log "$R/w1.log"; ls "$C2/.git"; fail 'lock named'; }
unlock "$C2"; sync m2 "$H2/shop" > "$R/w2.log" 2>&1 || { say_log "$R/w2.log"; fail 'sync after the cut'; }
[ "$(lines "$H2/shop/artifacts/large.csv")" = 20001 ] && [ -z "$(git -C "$C2" status --porcelain)" ] && ok 'a first checkout that was cut off is done again, completely' || { say_log "$R/w2.log"; git -C "$C2" status --short; fail 'first checkout'; }
rm -rf "$H2/shop/artifacts" "$C2"
(export FULL=1; ulimit -f 200; sync m2 "$H2/shop") > "$R/w3.log" 2>&1; grep -q 'large.csv' "$R/w3.log" || { say_log "$R/w3.log"; fail 'the disk was not full'; }
sync m2 "$H2/shop" > "$R/w4.log" 2>&1; G m2 "$H2/shop" artifacts publish > "$R/w5.log" 2>&1
[ "$(at "$ART" shop/large.csv | wc -l | tr -d ' ')" = 20001 ] && [ "$(lines "$H2/shop/artifacts/large.csv")" = 20001 ] && ok 'and so is one for which there was no room' || { say_log "$R/w4.log"; say_log "$R/w5.log"; fail 'first checkout on a full disk'; }

# An update of a file that is here. The old text is the first part of the new one.
UPD; all_quiet || fail 'before the cut update'
teammate "$ART" longer 'cp shop/large.csv x; cat x >> shop/large.csv; rm x; echo z > shop/z1.html'
cut_off read-tree m1 "$H1/shop" autoupdate run
[ "$(lines "$A/large.csv")" -lt 20001 ] || fail 'the update was not cut off'
refused 'nothing is published while an interrupted update cannot be put right' 'nothing was published: .*was interrupted.*index.lock'
G m1 "$H1/shop" doctor --offline > "$R/w6.log" 2>&1; grep -q 'FAIL artifacts: Git still runs.*index.lock' "$R/w6.log" && ! grep -q 'unpublished file' "$R/w6.log" && ok 'doctor names the lock file too' || { say_log "$R/w6.log"; fail 'doctor lock'; }
unlock "$C1"; G m1 "$H1/shop" artifacts status > "$R/w7.log" 2>&1; grep -q 'shared:     an update .* was interrupted; run gojo sync' "$R/w7.log" && ok 'status says that an update was interrupted' || { say_log "$R/w7.log"; fail 'status interrupted'; }
G m1 "$H1/shop" artifacts publish > "$R/w8.log" 2>&1; grep -q 'nothing to publish' "$R/w8.log" && [ "$(lines "$A/large.csv")" = 40002 ] && [ "$(at "$ART" shop/large.csv | wc -l | tr -d ' ')" = 40002 ] && all_quiet && ok 'the next publish puts a cut-off file right, and does not publish it' || { say_log "$R/w8.log"; git -C "$C1" status --short; fail 'cut update'; }
teammate "$ART" other 'long 20000 shop/large.csv other'
(export FULL=1; ulimit -f 200; UPD) > "$R/w9.log" 2>&1; [ "$(tail -1 "$A/large.csv")" != other ] || fail 'the disk was not full for the update'
G m1 "$H1/shop" artifacts publish > "$R/w10.log" 2>&1; grep -q 'nothing to publish' "$R/w10.log" && [ "$(tail -1 "$A/large.csv")" = other ] && [ "$(at "$ART" shop/large.csv | tail -1)" = other ] && all_quiet && ok 'the same when there was no room for it' || { say_log "$R/w10.log"; git -C "$C1" status --short; fail 'full disk update'; }
teammate "$ART" new-large 'long 20000 shop/new-large.csv end'
(export FULL=1; ulimit -f 200; UPD) > "$R/w11.log" 2>&1
[ ! -e "$A/new-large.csv" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && [ -z "$(ls "$C1/.git" | grep gojo-new)" ] && ok 'a new file without enough room does not appear at all' || { ls -la "$A"; fail 'half of a new file'; }

# An empty file is the first part of any file, but not when it was there before.
UPD; all_quiet || fail 'before the empty file'
teammate "$ART" there 'echo there > platform/empty.html'; : > "$H1/platform/artifacts/empty.html"; echo mine > "$A/own.html"
G m1 "$H1/shop" artifacts publish > "$R/w17.log" 2>&1; grep -q 'not all here yet' "$R/w17.log" && [ -f "$H1/platform/artifacts/empty.html" ] && [ ! -s "$H1/platform/artifacts/empty.html" ] && ok 'an empty file that was in the way before is not taken for a part' || { say_log "$R/w17.log"; fail 'empty file'; }
rm "$H1/platform/artifacts/empty.html"; G m1 "$H1/shop" artifacts publish > /dev/null 2>&1

# What somebody wrote after the interruption stays, and is named.
all_quiet || fail 'before the edit'
teammate "$ART" again 'long 20000 shop/large.csv again; echo z2 > shop/z2.html'
echo mine2 > "$A/own.html"
cut_off read-tree m1 "$H1/shop" artifacts publish
unlock "$C1"; echo 'my own text' > "$A/large.csv"
sync m1 "$H1/shop" > "$R/w12.log" 2>&1; grep -q 'left what is changed here' "$R/w12.log" && grep -q -- '- shop/large.csv' "$R/w12.log" && [ "$(cat "$A/large.csv")" = 'my own text' ] && ok 'what somebody wrote after the interruption stays, and is named' || { say_log "$R/w12.log"; fail 'edit after the cut'; }
git -C "$C1" show origin/main:shop/large.csv > "$A/large.csv"
G m1 "$H1/shop" artifacts publish > "$R/w13.log" 2>&1; all_quiet || { say_log "$R/w13.log"; git -C "$C1" status --short; fail 'after the edit'; }

# Killed between two steps, then the team changes its mind: nothing comes back, nothing is deleted.
KILL='kill -9 $(ps -o ppid= -p $PPID) $PPID'   # gojo, and the git it was starting
teammate "$ART" n 'echo n > shop/n.html; echo r > shop/r.html'; echo "$KILL" > "$R/hook"
(HOOK=$R/hook HOOK_AT=--index-info UPD) > /dev/null 2>&1; [ -f "$A/r.html" ] || fail 'not killed after the files were made'
teammate "$ART" n2 'echo n2 > shop/n.html; git rm -q shop/r.html'
G m1 "$H1/shop" artifacts publish > "$R/w14.log" 2>&1; grep -q 'nothing to publish' "$R/w14.log" && [ "$(cat "$A/n.html")" = n2 ] && [ ! -e "$A/r.html" ] && all_quiet && ok 'files that arrived before a kill are not published as new ones' || { say_log "$R/w14.log"; fail 'kill before the index'; }
teammate "$ART" title 'echo t > shop/Title.html'; UPD; teammate "$ART" lower 'git mv shop/Title.html shop/title.html'
printf '[ -e "%s/Title.html" ] || { rm -f "%s"; %s; }\n' "$A" "$R/hook" "$KILL" > "$R/hook"
(HOOK_ALWAYS=1 HOOK=$R/hook HOOK_AT=-C UPD) > /dev/null 2>&1
teammate "$ART" upper 'git mv shop/title.html shop/Title.html'; echo z > "$A/zz.html"
G m1 "$H1/shop" artifacts publish > "$R/w15.log" 2>&1; [ "$(at "$ART" shop/Title.html)" = t ] && [ "$(cat "$A/Title.html")" = t ] && all_quiet && ok 'nor is half of a rename published as a deletion' || { say_log "$R/w15.log"; fail 'kill in a rename'; }
# The branch has moved, only the record is still there.
teammate "$ART" moved 'echo moved > shop/moved.html; echo z3 > shop/z3.html; git rm -q shop/z4.html'
echo 'cp "$R/m1/home/gojo/acme/artifacts/.git/gojo-moving.json" "$R/record.json"' > "$R/hook"
HOOK=$R/hook HOOK_AT='gojo: fast-forward' UPD; [ -s "$R/record.json" ] && all_quiet || fail 'no record during the update'
cp "$R/record.json" "$C1/.git/gojo-moving.json"
G m1 "$H1/shop" artifacts publish > "$R/w16.log" 2>&1; grep -q 'nothing to publish' "$R/w16.log" && [ "$(cat "$A/moved.html" "$A/z3.html" | tr '\n' ' ')" = 'moved z3 ' ] && [ ! -e "$A/z4.html" ] && all_quiet && ok 'an update that was complete except for its record stays' || { say_log "$R/w16.log"; git -C "$C1" status --short; fail 'record after the branch'; }

# Browsing uses the same steps.
teammate "$ART" library 'mkdir library; long 20000 library/book.txt end; echo i > library/zindex.html'; UPD
cut_off set m1 "$H1/shop" artifacts browse library; unlock "$C1"
UPD; [ ! -e "$C1/library" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'a folder that was cut off while it was added is taken out again' || { git -C "$C1" status --short; ls "$C1/library"; fail 'cut browse'; }
G m1 "$H1/shop" artifacts browse library > /dev/null 2>&1; [ "$(tail -1 "$C1/library/book.txt")" = end ] || fail 'browse after the cut'
printf 'rm "%s/library/book.txt"; %s\n' "$C1" "$KILL" > "$R/hook"
(HOOK=$R/hook HOOK_AT=set G m1 "$H1/shop" artifacts browse library --remove) > /dev/null 2>&1
UPD; [ ! -e "$C1/library" ] && all_quiet && ok 'and one that was half removed is removed' || { git -C "$C1" status --short; fail 'cut removal'; }

# A file system without hard links.
echo 'import fs from "node:fs"; fs.linkSync = () => { throw Object.assign(new Error("no links"), { code: "ENOTSUP" }); };' > "$R/nolink.mjs"
teammate "$ART" linkless 'echo one > shop/linkless.html; printf "#!/bin/sh\n" > shop/run.sh; chmod +x shop/run.sh'
NODE_OPTIONS="--import=file://$R/nolink.mjs" UPD; [ "$(cat "$A/linkless.html")" = one ] && [ -x "$A/run.sh" ] && all_quiet && ok 'new files arrive on a file system without hard links' || { git -C "$C1" status --short; fail 'no hard links'; }
teammate "$ART" linkless2 'echo theirs > shop/taken.html'; echo "echo mine > '$A/taken.html'" > "$R/hook"
NODE_OPTIONS="--import=file://$R/nolink.mjs" HOOK=$R/hook HOOK_AT=--numstat UPD; [ "$(cat "$A/taken.html")" = mine ] && ok 'and do not take the place of a local one there' || fail 'overwritten without hard links'

# ── an edit in the second the file arrived ──────────────────────────────────
# Same length, same time, and an index of that second: only the content tells. (ctime cannot be set, so Git is told to ignore it.)
teammate "$ART" racy 'echo theirs > shop/racy.html'; UPD; git -C "$C1" config core.trustctime false
at_once() { python3 -I -c 'import os,sys
for p in sys.argv[1:]: os.utime(p, (1700000000, 1700000000))' "$@"; }
at_once "$A/racy.html"; git -C "$C1" update-index --refresh > /dev/null; echo edited > "$A/racy.html"; at_once "$A/racy.html" "$C1/.git/index"
G m1 "$H1/shop" artifacts publish > "$R/racy.log" 2>&1; git -C "$C1" config --unset core.trustctime
[ "$(at "$ART" shop/racy.html)" = edited ] && ok 'an edit of the same length, made in the second the file arrived, is published' || { say_log "$R/racy.log"; fail 'edit in the same second'; }

finish org-artifacts-publish 83
