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
cmd=$(sed -n 's/^.*\(git -C .* checkout .*\)$/\1/p' "$R/c2.log"); [ -n "$cmd" ] || { say_log "$R/c2.log"; fail 'no command in the message'; }
eval "$cmd" && [ "$(cat "$A/merge.md")" = theirs ] || fail "the command did not take the team's version"
echo ours >> "$A/merge.md"
G m1 "$H1/shop" artifacts publish > "$R/c3.log" 2>&1
[ "$(at "$ART" shop/merge.md | tr '\n' ' ')" = 'theirs ours ' ] && [ -z "$(at "$ART" shop/two.html)" ] && [ "$(at "$ART" shop/extra.html)" = extra ] && [ "$(at "$ART" shop/new.html)" = new ] && ok 'the command in the message resolves it, and the next publish goes through' || { say_log "$R/c3.log"; fail 'resolution'; }

# A teammate deletes a file that has changes here: another way out.
teammate "$ART" gone 'git rm -q shop/extra.html'; echo edit >> "$A/extra.html"
G m1 "$H1/shop" artifacts publish > "$R/c4.log" 2>&1 && fail 'an edit of a deleted file was published'
grep -q 'deleted or moved 1 file' "$R/c4.log" && ! grep -q checkout "$R/c4.log" || { say_log "$R/c4.log"; fail 'text for a deleted file'; }
mv "$A/extra.html" "$A/extra-mine.html"; G m1 "$H1/shop" artifacts publish > "$R/c5.log" 2>&1; [ -n "$(at "$ART" shop/extra-mine.html)" ] && [ -z "$(at "$ART" shop/extra.html)" ] && ok 'a file the team deleted can be published under another name' || { say_log "$R/c5.log"; fail 'modify/delete'; }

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
HOOK=$R/hook HOOK_AT=update-ref G m1 "$H1/shop" artifacts publish > "$R/k1.log" 2>&1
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
mv "$C1/shop" "$R/kept"; mkdir "$C1/shop"; refused 'an empty folder does not delete what the team has' 'would delete'
rmdir "$C1/shop"; mv "$R/kept" "$C1/shop"; [ "$(git -C "$C1" status --porcelain)" = '?? shop/fine.html' ] || { git -C "$C1" status --porcelain; fail 'state after refusals'; }
printf '#!/bin/sh\necho "policy: main is protected" >&2\nexit 1\n' > "$ART/hooks/pre-receive"; chmod +x "$ART/hooks/pre-receive"
refused "a server's refusal is shown and not retried" 'main is protected'; rm "$ART/hooks/pre-receive"
git -C "$H1/shop" remote remove origin; refused 'a workspace without an origin cannot claim' 'no origin'; git -C "$H1/shop" remote add origin "$SHOP_SSH"
G m1 "$H1/shop" artifacts publish > "$R/x.log" 2>&1 || { say_log "$R/x.log"; fail 'publish after the refusals'; }

finish org-artifacts-publish 28
