#!/bin/bash
# gojo docs, part 4: whose branch it is, and what counts as merged. A name that
# somebody else uses again after the merge, a branch that was rewritten before it.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/docs-command-lib.sh" || exit 1
second_member
prs() { js "$FAKE/gh.json" "const of=(b)=>j.filter((p)=>p.headRefName===b);$1"; } # prs STATEMENT: judge the pull requests on the host
send() { start "$1" a-b/c; echo "$1" > "$TREES/$1/context/repos/a-b/c/$1.md"; G docs finish "$1" --apply > "$R/p" 2>&1 || { cat "$R/p"; fail "send $1"; }; } # send NAME: a session with one doc and its pull request
bob() { # bob NAME: the second member takes that name for a session of their own and sends it
  G2 docs shop/api --name "$1" > "$R/b" 2>&1 && echo bob > "$W2/.worktrees/_workspace/$1/context/repos/shop/api/bob-$1.md" && G2 docs finish "$1" --apply > "$R/b" 2>&1 || { cat "$R/b"; fail "bob $1"; }
}

# 1. After the merge: the branch is deleted, kept, or used again by a teammate
for way in squash commit; do for after in deleted kept reused; do
  n=$way-$after; : > "$R/err"; : > "$R/p.json"; send "$n"; [[ $after == kept ]] && keep=keep || keep=
  # A last commit of a teammate, which this clone has never seen.
  [[ $after != kept ]] || { mate "$n"; echo fix > "$R/m/context/repos/a-b/c/fix-$n.md"; commit "$R/m" fix; git -C "$R/m" push -q; }
  merge_pr "$n" "$keep" "$way" || fail "merge $n"
  [[ $after != reused ]] || { bob "$n"; theirs=$(tip "$n"); }
  G docs finish "$n" > "$R/p" 2>&1 && grep -q 'the pull request is merged; remove the worktree' "$R/p" && ! grep -q 'somebody else' "$R/p" && G docs finish "$n" --json 2> "$R/err" > "$R/p.json" && js "$R/p.json" 'const r=j.repositories[0];return r.pullRequests.length===1&&r.pr.id===r.recordedPr.number' || { cat "$R/p" "$R/err" "$R/p.json"; tail -6 "$FAKE/calls"; fail "plan of $n"; }
  G docs finish "$n" --apply > "$R/p" 2>&1 && prs "return of('$n').length===$([[ $after == reused ]] && echo 2 || echo 1)" || { cat "$R/p"; fail "nothing new to send in $n"; }
  # One more doc goes to a branch and a pull request of the session's own.
  echo more > "$TREES/$n/context/repos/a-b/c/more-$n.md"; G docs finish "$n" --apply > "$R/p" 2>&1 || { cat "$R/p"; fail "more docs in $n"; }
  if [[ $after == reused ]]; then
    own=$n-2; [[ $(tip "$n") == "$theirs" ]] && prs "const p=of('$n').at(-1);return p.state==='OPEN'&&!p.body.includes('more-')&&of('$own').length===1" || { cat "$R/p"; fail "the teammate's branch in $n"; }
  else own=$n; fi
  git -C "$SHOP" cat-file -e "$own:context/repos/a-b/c/more-$n.md" && prs "const p=of('$own').at(-1);return p.state==='OPEN'&&p.body.includes('more-$n.md')" || { cat "$R/p"; fail "own pull request of $n"; }
  merge_pr "$own" "$keep" "$way"; [[ $after != reused ]] || merge_pr "$n" "" "$way"
  G docs finish "$n" --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/$n && -z $(git -C "$WS" branch --list "$n*") ]] || { cat "$R/p"; fail "cleanup of $n"; }
  ok "$way merge, branch $after: the session keeps to its own pull request, sends new docs in another one and is cleaned up"
done; done
# Cleaned up at once, while the teammate's pull request of the same name is open
for way in squash commit; do
  n=leftover-$way; send "$n"; merge_pr "$n" "" "$way"; bob "$n"
  G docs finish "$n" --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/$n ]] && git -C "$SHOP" show-ref -q "$n" && ok "$way merge: a teammate's open pull request of the same name does not hold the cleanup" || { cat "$R/p"; fail "cleanup of $n"; }
done

# 2. Closed without a merge
closed() { node -e 'const fs=require("fs"),f=process.argv[1],a=JSON.parse(fs.readFileSync(f));for(const p of a)if(p.headRefName===process.argv[2]&&p.state==="OPEN"){p.state="CLOSED";p.headRefOid=process.argv[3]}fs.writeFileSync(f,JSON.stringify(a))' "$FAKE/gh.json" "$1" "$(tip "$1")"; }
send no; closed no; n=$(mutations)
refused() { G docs finish no > "$R/p" 2>&1 && grep -q 'closed without a merge, so nothing is sent again' "$R/p" && G docs finish no --apply > "$R/p" 2>&1 && ! grep -q 'pushed\|opened' "$R/p" && [[ $(mutations) == "$n" ]] && ! G docs finish no --cleanup > "$R/p" 2>&1 && grep -q 'no merged PR covers' "$R/p" && [[ -f $TREES/no/context/repos/a-b/c/no.md ]]; }
refused && git -C "$SHOP" branch -qD no && refused && ! git -C "$SHOP" show-ref -q no && ok 'a pull request that was closed is not sent again by itself, and the docs stay' || { cat "$R/p"; fail 'closed pull request'; }
bob no; theirs=$(tip no); n=$(mutations)
refused && [[ $(tip no) == "$theirs" ]] && echo again > "$TREES/no/context/repos/a-b/c/again.md" && G docs finish no --apply > "$R/p" 2>&1 && [[ $(tip no) == "$theirs" ]] && prs "return of('no-2').length===1&&of('no').length===2" && ok 'also when a teammate has the name now; a new doc goes to a branch of its own' || { cat "$R/p"; fail 'closed and reused'; }

# 3. Whose branch it is cannot be told
send who; merge_pr who "" commit; bob who; theirs=$(tip who); echo x > "$TREES/who/context/repos/a-b/c/x.md"; mv "$R/bin/gh" "$R/gh.away"; printf '#!/bin/sh\n[ "$1" = --version ] && exit 0\necho "no network" >&2; exit 1\n' > "$R/bin/gh"; chmod +x "$R/bin/gh"
refuses "do not show whether that branch is still this session's.*no network" G docs finish who --apply && [[ $(tip who) == "$theirs" ]] && rm "$TREES/who/context/repos/a-b/c/x.md" && ! G docs finish who --cleanup > "$R/p" 2>&1 && grep -q "do not show whether that branch is still this session's" "$R/p" && [[ -d $TREES/who ]] && ok 'without an answer nothing is pushed and nothing is removed, and the reason is named' || { cat "$R/out" "$R/p"; fail 'unknown owner'; }
mv "$R/gh.away" "$R/bin/gh"
# The worktree and the branch are gone here too: the session does not start again from the teammate's branch
rm -rf "$TREES/who"; git -C "$WS" worktree prune; git -C "$WS" branch -qD who
G docs a-b/c --name who > "$R/p" 2>&1 && grep -q "somebody else's now" "$R/p" && [[ -f $TREES/who/context/repos/a-b/c/who.md && ! -e $TREES/who/context/repos/shop/api/bob-who.md ]] && ok "a session whose folder was deleted does not come back on a teammate's branch" || { cat "$R/p"; fail 'restored from a foreign branch'; }

# 4. A teammate rewrote the branch before the merge
rewrite() { # rewrite NAME [KEEP]: force-push the branch without this session's commit, with its doc only when KEEP is given
  mate "$1"; cp "$R/m/context/repos/a-b/c/$1.md" "$R/kept.md"; git -C "$R/m" reset -q --hard origin/shop; mkdir -p "$R/m/context/repos/a-b/c"; echo mate > "$R/m/context/repos/a-b/c/mate-$1.md"
  [[ -z ${2:-} ]] || cp "$R/kept.md" "$R/m/context/repos/a-b/c/$1.md"; commit "$R/m" rewritten; git -C "$R/m" push -qf; }
for gone in '' gone; do
  n=lost$gone; send "$n"; rewrite "$n"; merge_pr "$n"; [[ -z $gone ]] || git -C "$SHOP" gc -q --prune=now # nobody can show the merged commit any more
  G docs finish "$n" > "$R/p" 2>&1; grep -q "merged without this session's last commit, and on shop these files are missing or different: context/repos/a-b/c/$n.md" "$R/p" && ! grep -q 'remove the worktree with' "$R/p" && ! G docs finish "$n" --cleanup > "$R/p" 2>&1 && grep -q "missing or different: context/repos/a-b/c/$n.md" "$R/p" && [[ -f $TREES/$n/context/repos/a-b/c/$n.md && -n $(git -C "$WS" branch --list "$n") ]] && ok "docs that were dropped before the merge keep the worktree${gone:+, also when the merged commit cannot be had}" || { cat "$R/p"; fail "dropped docs in $n"; }
done
G docs finish lost --apply > "$R/p" 2>&1 && git -C "$SHOP" cat-file -e lost:context/repos/a-b/c/lost.md && prs "return of('lost').length===2" && ok 'and --apply sends them in a new pull request' || { cat "$R/p"; fail 'dropped docs again'; }
for gone in '' gone; do
  n=same$gone; send "$n"; rewrite "$n" keep; merge_pr "$n"; [[ -z $gone ]] || git -C "$SHOP" gc -q --prune=now
  G docs finish "$n" --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/$n ]] || { cat "$R/p"; fail "rewritten with the docs in $n"; }
done; ok 'a rewritten branch that holds the same docs is cleaned up'
send added; mate added; echo fix > "$R/m/context/repos/a-b/c/fix-added.md"; commit "$R/m" fix; git -C "$R/m" push -q; merge_pr added; mate shop; echo later > "$R/m/context/repos/a-b/c/added.md"; commit "$R/m" later; git -C "$R/m" push -q
G docs finish added --cleanup > "$R/p" 2>&1 && [[ ! -e $TREES/added ]] && ok 'a merged commit that contains the docs is proof, also when the team changed them afterwards' || { cat "$R/p"; fail 'fetched merge'; }

finish docs-command-merge 17
