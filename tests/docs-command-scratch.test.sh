#!/bin/bash
# gojo docs, part 2: scratch worktrees and what is harvested from them, a start that
# meets another run or is killed, records that are damaged or came with a pull.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/docs-command-lib.sh" || exit 1

# The team branch has docs of shop/api already: the README.md gojo makes, and ARCHITECTURE.md.
start first shop/api; echo '# Architecture' > "$TREES/first/context/repos/shop/api/ARCHITECTURE.md"
G docs finish first --apply > "$R/p" 2>&1 && merge_pr first && G docs finish first --cleanup > "$R/p" 2>&1 || { cat "$R/p"; fail 'docs on the team branch'; }

# 1. Scratch worktrees and harvest
G docs shop/api,shop/web --name try --scratch > "$R/try" 2>&1 || { cat "$R/try"; fail 'scratch start'; }
SA=$WS/.worktrees/shop/api/try-scratch; SW=$WS/.worktrees/shop/web/try-scratch; TD=$TREES/try/context/repos/shop
js "$TASKS/try.json" 'return j.scratch===true&&j.repos.length===1&&j.docsRepos[0].code===".worktrees/shop/api/try-scratch"&&/^[0-9a-f]{40}$/.test(j.docsRepos[0].scratchBase)' && [[ $(git -C "$SA" rev-parse HEAD) == $(git -C "$R/api.git" rev-parse main) ]] && grep -qF "cd $SA && claude --add-dir $TD/api --add-dir $TD/web --add-dir $SW" "$R/try" && ok '--scratch reads the code in throwaway worktrees of the declared branch' || { cat "$R/try"; fail 'scratch record'; }
echo 'console.log(1)' >> "$SA/app.js"; mkdir "$SA/build"; echo x > "$SA/build/out.md"
! git -C "$SA" push > "$R/push" 2>&1 && ! git -C "$SA" -c push.default=current push > "$R/push" 2>&1 && [[ -z $(git -C "$R/api.git" branch --list '*scratch*') ]] && ok 'a git push there fails' || { cat "$R/push"; fail 'scratch push'; }
G docs finish try > "$R/plan" 2>&1; grep -q 'shop/api, scratch worktree: no other docs' "$R/plan" && ok 'code changes and ignored files are not harvested' || { cat "$R/plan"; fail 'harvest noise'; }
mkdir -p "$SA/docs/flows"; echo '# Mine' > "$SA/docs/ARCHITECTURE.md"; echo 'graph LR; A-->B' > "$SA/docs/flows/sync.mmd"; echo '# api, longer' > "$SA/README.md"
echo '# Notes' > "$SA/notes.md"; git -C "$SA" add notes.md; git -C "$SA" commit -qm notes; ln -s /etc/hosts "$SA/link.md"; echo draft > "$SA/draft.md"; echo '# Setup' > "$SW/setup.md"
G docs finish try --json > "$R/plan.json" 2> /dev/null
js "$R/plan.json" 'const s=Object.fromEntries(j.docs.harvest.map((h)=>[`${h.ref}:${h.source}`,`${h.state} ${h.target}`]));return !j.ok&&Object.keys(s).length===6&&s["shop/api:docs/flows/sync.mmd"]==="copy context/repos/shop/api/flows/sync.mmd"&&s["shop/api:README.md"].startsWith("copy ")&&s["shop/api:notes.md"].startsWith("copy ")&&s["shop/web:setup.md"].startsWith("copy ")&&s["shop/api:docs/ARCHITECTURE.md"].startsWith("blocked ")' && ok 'the plan lists new, changed and committed docs, without a leading docs/, and no symlink' || fail 'harvest plan'
refuses 'docs/ARCHITECTURE.md from the scratch worktree differs from context/repos/shop/api/ARCHITECTURE.md' G docs finish try --apply && [[ ! -e $TD/api/notes.md && $(git -C "$TREES/try" status --porcelain) == '' ]] && ok 'a different file in the docs folder stops --apply before anything is copied' || fail 'harvest conflict'
refuses 'matches no doc' G docs finish try --apply --exclude 'nope/*' && refuses 'differs from' G docs finish try --apply --exclude '*.md' && ok '* stays in one folder, and an --exclude that matches nothing is refused' || fail 'exclude rules'
G docs finish try --apply --exclude 'docs/ARCH*.md' --exclude '**/draft.md' > "$R/ap" 2>&1 || { cat "$R/ap"; fail 'harvest apply'; }
[[ $(git -C "$SHOP" diff --name-only shop try | tr '\n' ' ') == 'context/repos/shop/api/README.md context/repos/shop/api/flows/sync.mmd context/repos/shop/api/notes.md context/repos/shop/web/setup.md ' && $(git -C "$SHOP" show try:context/repos/shop/api/README.md) == '# api, longer' ]] && ok '--apply copies them into the docs folders and sends them; --exclude leaves files out' || { cat "$R/ap"; fail 'harvested files'; }
echo 'edited by hand' >> "$TD/api/notes.md"; echo 'graph LR; A-->C' > "$SA/docs/flows/sync.mmd"; rm "$TD/web/setup.md"
G docs finish try --apply > "$R/ap" 2>&1 && git -C "$SHOP" show try:context/repos/shop/api/notes.md | grep -q 'by hand' && git -C "$SHOP" show try:context/repos/shop/api/flows/sync.mmd | grep -q C && ! git -C "$SHOP" cat-file -e try:context/repos/shop/web/setup.md 2> /dev/null && ! git -C "$SHOP" cat-file -e try:context/repos/shop/api/draft.md 2> /dev/null && [[ $(git -C "$SHOP" show try:context/repos/shop/api/ARCHITECTURE.md) != '# Mine' ]] && ok 'a file left out once stays out of later runs; they keep edits and deletions in the docs folder and follow a file nobody edited there' || { cat "$R/ap"; fail 'second harvest'; }
echo more >> "$SA/notes.md"; refuses 'notes.md from the scratch worktree differs' G docs finish try --apply && ok 'a file edited on both sides is never overwritten' || fail 'both edited'
head -c 1100000 /dev/zero | tr '\0' a > "$SA/huge.md"; refuses 'larger than 1 MiB' G docs finish try --apply && rm "$SA/huge.md" && echo '# Notes' > "$SA/notes.md" && ok 'a file over the size limit is refused' || fail 'huge file'
refuses 'still open' G docs finish try --cleanup && [[ -d $SA && -d $SW ]] && ok 'cleanup before the merge keeps the scratch worktrees' || fail 'early scratch cleanup'
merge_pr try; echo late > "$SW/late.md"
refuses 'docs that were not sent: late.md' G docs finish try --cleanup && [[ -f $SW/late.md && -d $TREES/try ]] && js "$TASKS/try.json" 'return j.status==="active"' && ok 'docs that were not sent keep the scratch worktree and the session' || fail 'unsent docs'
G docs finish try --cleanup --exclude late.md > "$R/cl" 2>&1 || { cat "$R/cl"; fail 'scratch cleanup'; }
[[ ! -e $SA && ! -e $SW && ! -e $TREES/try ]] && js "$TASKS/try.json" 'return j.status==="merged"&&j.scratch===false&&j.docsRepos[0].code==="repos/shop/api"' && snapshot | diff "$R/before" - && [[ -z $(git -C "$R/api.git" branch --list '*scratch*' 'try*') ]] && ok 'cleanup removes them with their branches; the main clones and their remotes never saw them' || { cat "$R/cl"; fail 'scratch left'; }
G start S-1 --repos a-b/c --docs --scratch > /dev/null 2> "$R/err" && js "$TASKS/S-1.json" 'return j.kind==="docs"&&j.scratch===true&&j.docsRepos[0].code.endsWith("S-1-scratch")' && G finish S-1 --cleanup > /dev/null 2>&1 && [[ ! -e $WS/.worktrees/a-b/c/S-1-scratch ]] && ok 'gojo start --docs --scratch and gojo finish do the same' || { cat "$R/err"; fail 'start --scratch'; }
# A folder deleted by hand, the declared branch pulled in, and a switch to another branch
G docs a-b/c --name spare > /dev/null 2>&1 && js "$TASKS/spare.json" 'return j.scratch===false' && G docs a-b/c --name spare --scratch > "$R/sp" 2>&1 && js "$TASKS/spare.json" 'return j.scratch===true' && ok '--scratch can be added to an open session' || { cat "$R/sp"; fail 'add scratch'; }
SP=$WS/.worktrees/a-b/c/spare-scratch; rm -rf "$SP"; G docs a-b/c --name spare > "$R/sp" 2>&1 && [[ -f $SP/app.js && $(git -C "$SP" branch --show-current) == spare-scratch ]] && ok 'a deleted scratch folder comes back' || { cat "$R/sp"; fail 'restore scratch'; }
git clone -q "$R/dash1.git" "$R/mate2"; echo up > "$R/mate2/upstream.md"; commit "$R/mate2" up; git -C "$R/mate2" push -q origin main; git -C "$SP" pull -q --ff-only origin main; git -C "$SP" fetch -q origin
[[ -f $SP/upstream.md ]] && G docs finish spare > "$R/sp" 2>&1 && grep -q 'nothing to send' "$R/sp" && ok 'docs pulled from the declared branch are not harvested' || { cat "$R/sp"; fail 'pulled docs'; }
(cd "$SP" && refuses 'inside this worktree' G docs finish spare --cleanup) && git -C "$SP" switch -qc real-work && refuses 'is on branch real-work' G docs finish spare --cleanup && [[ -d $SP && -d $TREES/spare ]] && ok 'a scratch worktree switched to other work is kept' || fail 'switched scratch'
git -C "$SP" switch -q spare-scratch; G docs finish spare --cleanup > "$R/sp" 2>&1 && [[ ! -e $SP && ! -e $TREES/spare && -n $(git -C "$WS/repos/a-b/c" branch --list real-work) ]] && ok 'an unused scratch session is removed' || { cat "$R/sp"; fail 'drop scratch session'; }
git -C "$WS/repos/a/b-c" branch docs-a-b-c-scratch; G docs a/b-c --scratch --json > "$R/n.json" 2> "$R/err" && js "$R/n.json" 'return j.id==="docs-a-b-c-2"' && G docs finish docs-a-b-c-2 --cleanup > /dev/null 2>&1 && ok 'a taken scratch branch means the next name' || { cat "$R/err"; fail 'scratch free name'; }
mv "$R/web.git" "$R/web.away"; ! G docs shop/api,shop/web --name half --scratch > "$R/half" 2>&1 && [[ ! -e $TREES/half && ! -e $WS/.worktrees/shop/api/half-scratch && ! -e $TASKS/half.json && -z $(git -C "$WS/repos/shop/api" branch --list 'half*')$(git -C "$WS" branch --list half) ]] && ok 'a start that fails half-way leaves nothing behind' || { cat "$R/half"; fail rollback; }
mv "$R/web.away" "$R/web.git"
start plain shop/api; refuses 'matches no doc' G docs finish plain --exclude '*.md' && ok '--exclude needs a scratch worktree' || fail '--exclude without scratch'

# 2. Starting scratch while --apply runs
start race shop/web; echo r > "$TREES/race/context/repos/shop/web/r.md"; mv "$R/bin/gh" "$R/bin/gh-real"
printf '#!/bin/sh\n[ "$2" = create ] && { touch "$FAKE/creating"; sleep 3; }\nexec "%s/bin/gh-real" "$@"\n' "$R" > "$R/bin/gh"; chmod +x "$R/bin/gh"
G docs finish race --apply > "$R/p" 2>&1 & job=$!
for _ in $(seq 100); do [[ -e $FAKE/creating ]] && break; sleep 0.1; done
G docs shop/web --name race --scratch > "$R/s" 2>&1; rc=$?; wait $job; mv "$R/bin/gh-real" "$R/bin/gh"
[[ $rc == 0 ]] && js "$TASKS/race.json" 'return j.scratch===true&&j.docsRepos[0].code===".worktrees/shop/web/race-scratch"&&/^[0-9a-f]{40}$/.test(j.docsRepos[0].scratchBase)&&j.repos[0].pr.number>0&&Boolean(j.repos[0].finish.pushedAt)' && ok 'neither loses what the other wrote in the record' || { cat "$R/p" "$R/s"; fail 'record race'; }

# 3. Links in generated docs
start links shop/api --scratch; LS=$WS/.worktrees/shop/api/links-scratch; LD=$TREES/links/context/repos/shop/api; mkdir -p "$LS/docs/img" "$LS/assets"
echo '<svg/>' > "$LS/docs/img/a.svg"; echo png > "$LS/docs/img/b c.png"; echo jpg > "$LS/docs/img/d.jpg"; echo '<svg/>' > "$LS/assets/up.svg"; mkdir "$R/private"; echo secret > "$R/private/s.png"; ln -s "$R/private" "$LS/docs/linked"
printf '# Sys\n[app](../app.js) [gone](gone.md)\n![a](img/a.svg) ![b](<img/b c.png>)\n<img src="img/d.jpg"> ![up](../assets/up.svg) ![s](linked/s.png)\n' > "$LS/docs/SYS.md"; printf '# Top\n![a](docs/img/a.svg)\n' > "$LS/TOP.md"
G docs finish links --json > "$R/l.json" 2> /dev/null; js "$R/l.json" 'const t=j.docs.harvest.filter((h)=>h.state==="copy").map((h)=>h.target.replace("context/repos/shop/api/","")).sort();const w=j.warnings.join("\n");return j.ok&&t.join()==="SYS.md,TOP.md,docs/img/a.svg,img/a.svg,img/b c.png"&&/docs\/SYS.md shows docs\/img\/d.jpg, which is not copied: only/.test(w)&&/assets\/up.svg, which is not copied: the link leads out/.test(w)&&/linked\/s.png, which is not copied: it is behind a symbolic link/.test(w)' && ok 'images a harvested doc shows come along; the plan names the ones that cannot' || fail 'harvested images'
G docs finish links --apply > "$R/l" 2>&1 && grep -q 'broken link: gone.md' "$R/l" && [[ -f "$LD/img/b c.png" ]] && git -C "$SHOP" cat-file -e "links:context/repos/shop/api/docs/img/a.svg" && ok 'a broken link is a warning and does not stop --apply' || { cat "$R/l"; fail 'broken link blocks'; }

# 4. A start that is killed half-way
real=$(command -v git)
kill_at() { # kill_at N COMMAND...: kill gojo right after its Nth git worktree add
  printf '#!/bin/sh\n"%s" "$@"; rc=$?\ncase " $* " in *" worktree add "*) echo x >> "$FAKE/adds"; [ "$(wc -l < "$FAKE/adds")" -eq %s ] && kill -9 $PPID;; esac\nexit $rc\n' "$real" "$1" > "$R/bin/git"; chmod +x "$R/bin/git"; rm -f "$FAKE/adds"; shift; ("$@") > /dev/null 2>&1; local rc=$?; rm "$R/bin/git"; hash -r; [[ $rc -ne 0 ]]; }
kill_at 1 G docs a-b/c,shop/api && [[ -d $TREES/docs-a-b-c-and-1-more ]] && G docs list > "$R/k" 2>&1 && grep -q 'a-b/c, shop/api' "$R/k" && G docs shop/api,a-b/c --json > "$R/k.json" 2> "$R/err" && js "$R/k.json" 'return !j.starting&&j.id==="docs-a-b-c-and-1-more"&&j.repos[0].baseCommit.length===40' && [[ $(ls -d "$TREES"/docs-a-b-c-and-1-more* | wc -l) -eq 1 ]] && ok 'the next run completes a start that was killed, instead of starting another' || { cat "$R/err" "$R/k"; ls "$TREES"; fail 'killed start'; }
kill_at 2 G docs shop/web --name cut --scratch && G docs shop/web --name cut > "$R/k" 2>&1 && js "$TASKS/cut.json" 'return j.scratch===true&&!j.starting&&j.docsRepos[0].code===".worktrees/shop/web/cut-scratch"&&j.docsRepos[0].scratchBase.length===40' && G docs finish cut --cleanup > "$R/k" 2>&1 && [[ ! -e $WS/.worktrees/shop/web/cut-scratch && ! -e $TREES/cut ]] && ok 'also with a scratch worktree' || { cat "$R/k"; fail 'killed scratch start'; }
printf '#!/bin/sh\ncase " $* " in *" worktree add "*) kill -9 $PPID; exit 1;; esac\nexec "%s" "$@"\n' "$real" > "$R/bin/git"; chmod +x "$R/bin/git"; (G docs shop/web --name early > /dev/null 2>&1); rm "$R/bin/git"; hash -r
refuses 'start of this session was interrupted.*gojo docs shop/web --name early, or drop it' G docs finish early && refuses 'was interrupted' G docs finish early --apply && git -C "$WS" branch early && G docs finish early --cleanup > "$R/k" 2>&1 && js "$TASKS/early.json" 'return j.status==="merged"&&!j.starting' && [[ -z $(git -C "$WS" branch --list early) ]] && ! grep -q '^early ' <(G docs list 2>&1) && ok 'a start that was killed before it had a worktree is named as that and can be dropped' || { cat "$R/k" "$R/out"; fail 'killed before the worktree'; }
kill_at 1 G docs shop/web --name later; echo l > "$TREES/later/context/later.md"
refuses 'was interrupted.*complete it with gojo docs shop/web --name later$' G docs finish later && ! G docs finish later --cleanup > "$R/k" 2>&1 && grep -q 'kept its worktree: the start of this session was interrupted' "$R/k" && [[ -f $TREES/later/context/later.md ]] && G docs shop/web --name later > "$R/k" 2>&1 && G docs finish later > "$R/k" 2>&1 && grep -q 'later.md' "$R/k" && ok 'with a worktree it is kept, and the command it names completes it' || { cat "$R/k" "$R/out"; fail 'killed after the worktree'; }

# 5. Damaged records
echo '{"schema":1,"kind":"docs","id":"bad1","branch":"b","status":"active","repos":{},"docsRepos":[]}' > "$TASKS/bad1.json"
echo '{"schema":1,"kind":"docs","id":"bad2","branch":"b","status":"active","repos":[{"ref":"_workspace/repository","path":".worktrees/x"}],"docsRepos":[null]}' > "$TASKS/bad2.json"
printf '{"cwd":"%s","tool_name":"Write","tool_input":{"file_path":"%s/wiki/a.md","content":"x"}}' "$WS" "$WS" | G hook pre-tool-use > "$R/hook" 2>&1; ! grep -q 'deny' "$R/hook" && ok 'a damaged docs record does not block other writes' || { cat "$R/hook"; fail 'damaged record blocks writes'; }
G docs list --json > "$R/d.json" 2> "$R/err" && js "$R/d.json" 'return j.length>3&&!j.some((s)=>/^bad/.test(s.name))' && ok 'gojo docs list skips it' || { cat "$R/err"; fail 'damaged record in list'; }
G status --json > "$R/d.json" 2> "$R/err" && js "$R/d.json" 'return j.tasks.invalid===1||j.tasks.active.length>3' && ok 'and so does gojo status' || { cat "$R/err"; fail 'damaged record in status'; }
rm "$TASKS/bad1.json" "$TASKS/bad2.json"

# 6. Records that came with a pull
for n in docs-a-b-c pulled; do echo '{"schema":1,"id":"'$n'","slug":"'$n'","branch":"'$n'","status":"active","repos":[]}' > "$TASKS/$n.json"; git -C "$WS" add -f "$TASKS/$n.json"; done; cksum "$TASKS"/{docs-a-b-c,pulled}.json > "$R/pulled"
refuses "pulled.json is in the workspace's Git.*git rm -r --cached .gojo/state" G docs a-b/c --name pulled && refuses "pulled.json is in the workspace's Git" G start pulled --repos shop/web && [[ ! -e $TREES/pulled && -z $(git -C "$WS" branch --list pulled)$(git -C "$WS/repos/shop/web" branch --list pulled) ]] && ok 'gojo does not write its own record over one that is in Git, and creates nothing' || fail 'wrote over a pulled record'
G docs a-b/c --json > "$R/n.json" 2> "$R/err" && js "$R/n.json" 'return j.id==="docs-a-b-c-3"' && G docs a-b/c --json > "$R/n.json" 2> "$R/err" && js "$R/n.json" 'return j.id==="docs-a-b-c-3"' && cksum "$TASKS"/{docs-a-b-c,pulled}.json | diff "$R/pulled" - && ok 'an automatic name steps past it, and that session is found again' || { cat "$R/err"; fail 'name of a pulled record'; }
git -C "$WS" rm -rq --cached .gojo/state

finish docs-command-scratch 34
