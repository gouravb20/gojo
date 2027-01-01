#!/bin/bash
# The organization's artifacts repository, part 1: the shared clone and the link,
# the first publish, several workspaces and machines, background updates.
# Parts 2 and 3: org-artifacts-publish and org-artifacts-workspaces.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/org-artifacts-lib.sh" || exit 1

# ── an empty repository, the link and what comes with it ────────────────────
workspace m1 "$H1/shop" "$SHOP_SSH" "$URL"
mkdir -p "$H1/shop/.claude" "$A"
echo '{"env":{"KEEP":"1"},"permissions":{"allow":["Bash(ls:*)"],"additionalDirectories":["/somewhere/else"]}}' > "$S"
sync m1 "$H1/shop" > "$R/s1.log" 2>&1 || { say_log "$R/s1.log"; fail 'first sync with an empty repository'; }
[ -L "$A" ] && [ "$(readlink "$A")" = ../artifacts/shop ] && [ -d "$C1/shop" ] && ok 'sync clones an empty repository and links artifacts/ (an empty folder) to ../artifacts/shop' || { say_log "$R/s1.log"; ls -la "$H1/shop"; fail 'link'; }
[ "$(git -C "$C1" symbolic-ref HEAD)" = refs/heads/main ] && [ "$(git -C "$C1" config core.sparseCheckoutCone)" = true ] && [ "$(git -C "$C1" sparse-checkout list)" = shop ] && ok 'the clone is on the declared branch and sparse, in cone mode' || fail 'sparse clone'
[ "$(json "$S" .permissions.additionalDirectories)" = "[\"/somewhere/else\",\"$C1/shop\"]" ] && [ "$(json "$S" .env.KEEP)" = 1 ] && [ "$(json "$S" .permissions.allow)" = '["Bash(ls:*)"]' ] && ok "the folder's real path is one of Claude's working folders; other settings are kept" || { cat "$S"; fail 'additionalDirectories'; }
sync m1 "$H1/shop" > "$R/s2.log" 2>&1 || { say_log "$R/s2.log"; fail 'second sync'; }
[ "$(json "$S" .permissions.additionalDirectories.length)" = 2 ] && ok 'a second sync adds nothing' || { cat "$S"; fail 'entry added twice'; }
[ "$(json "$C1/.git/gojo-workspaces.json" .folders.shop)" = "[\"$H1/shop\"]" ] && ok 'the clone knows which workspace a folder belongs to' || { cat "$C1/.git/gojo-workspaces.json"; fail 'owners file'; }
[ -z "$(git -C "$H1/shop" status --porcelain -- artifacts)" ] && grep -qx '/artifacts' "$H1/shop/.gitignore" && ok 'the workspace repository ignores the link' || fail 'link not ignored'
[ "$(G m1 "$H1/shop" artifacts path)" = "$A" ] && ok 'artifacts path prints the path in the workspace' || fail 'path'
(cd "$A" && on m1 node "$SOURCE/gojo.mjs" artifacts path) > "$R/path.log" 2>&1; grep -qx "$A" "$R/path.log" && ok 'a command run inside the folder acts on its workspace' || { say_log "$R/path.log"; fail 'resolution from inside'; }

# ── first publish: the claim, one folder, one commit ────────────────────────
G m1 "$H1/shop" artifacts publish > "$R/p0.log" 2>&1 || { say_log "$R/p0.log"; fail 'publish of an empty folder'; }
grep -q 'nothing to publish' "$R/p0.log" && [ -z "$(tip "$ART")" ] && ok 'an empty folder publishes (and claims) nothing' || { say_log "$R/p0.log"; fail 'empty publish'; }
echo '<h1>one</h1>' > "$A/report.html"; mkdir "$A/sub dir"; echo é > "$A/sub dir/ünï.md"
G m1 "$H1/shop" artifacts publish -m 'first report' > "$R/p1.log" 2>&1 || { say_log "$R/p1.log"; fail 'first publish'; }
[ "$(at "$ART" shop/report.html)" = '<h1>one</h1>' ] && [ "$(at "$ART" "shop/sub dir/ünï.md")" = é ] && ok 'the first publish creates the branch with the files' || { say_log "$R/p1.log"; fail 'content'; }
[ "$(git -C "$ART" log -1 --format=%s main)" = 'artifacts(shop): first report' ] && ok 'the message is artifacts(<folder>): <message>' || fail 'message'
at "$ART" .gojo-artifacts.json > "$R/index.json"
[ "$(json "$R/index.json" .folders.shop)" = https://git.example.com/acme/shop-space ] && ok 'it claims the folder with the normalized address of the workspace repository' || { cat "$R/index.json"; fail 'claim'; }
[ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && [ -f "$C1/.gojo-artifacts.json" ] && ok 'the clone is on the published commit and clean' || { git -C "$C1" status; fail 'clone after publish'; }
before=$(tip "$ART"); G m1 "$H1/shop" artifacts publish > "$R/p2.log" 2>&1; grep -q 'nothing to publish' "$R/p2.log" && [ "$(tip "$ART")" = "$before" ] && ok 'publishing again without a change says so' || { say_log "$R/p2.log"; fail 'second publish'; }

# ── another workspace on the same machine, another person's machine ─────────
workspace m1 "$H1/platform" "$PLAT" "$URL"
sync m1 "$H1/platform" > "$R/s3.log" 2>&1 || { say_log "$R/s3.log"; fail 'sync platform'; }
[ "$(git -C "$C1" sparse-checkout list | tr '\n' ' ')" = 'platform shop ' ] && [ "$(cd "$H1/platform/artifacts" && pwd -P)" = "$C1/platform" ] && ok 'two workspaces of one organization share one clone' || { say_log "$R/s3.log"; fail 'shared clone'; }
echo p > "$H1/platform/artifacts/plan.html"; echo s >> "$A/report.html"
git -C "$C1" add shop/report.html   # staged by hand, in the other workspace's folder
G m1 "$H1/platform" artifacts publish -m plan > "$R/p3.log" 2>&1 || { say_log "$R/p3.log"; fail 'publish platform'; }
[ "$(git -C "$ART" show --name-only --format= main | sort | tr '\n' ' ')" = '.gojo-artifacts.json platform/plan.html ' ] && ok 'a publish commits only its folder and the index, whatever else is changed or staged' || { git -C "$ART" show --stat main; fail 'other folder committed'; }
[ "$(git -C "$C1" status --porcelain)" = 'M  shop/report.html' ] && [ "$(tail -1 "$A/report.html")" = s ] && ok "the other workspace's change is still there, staged as it was" || { git -C "$C1" status --porcelain; fail 'other folder touched'; }
G m1 "$H1/shop" artifacts publish -m again > "$R/p4.log" 2>&1 || { say_log "$R/p4.log"; fail 'publish shop again'; }

workspace m2 "$H2/shop" "$SHOP_HTTPS" "$URL"
sync m2 "$H2/shop" > "$R/s4.log" 2>&1 || { say_log "$R/s4.log"; fail 'sync on the second machine'; }
[ "$(cat "$H2/shop/artifacts/report.html")" = "$(at "$ART" shop/report.html)" ] && [ ! -e "$C2/platform" ] && ok "a teammate's sync brings the folder, and no other folder" || { say_log "$R/s4.log"; fail 'teammate clone'; }
git -C "$C2" rev-list --objects --all --missing=print > "$R/missing.log"; grep -q '^?' "$R/missing.log" && ok 'the clone is blobless: contents of other folders were not downloaded' || fail 'not a partial clone'
echo two > "$H2/shop/artifacts/two.html"
G m2 "$H2/shop" artifacts publish -m two > "$R/p5.log" 2>&1; [ "$(at "$ART" shop/two.html)" = two ] && ok 'the HTTPS address of the same workspace repository matches the claim made over SSH' || { say_log "$R/p5.log"; fail 'ssh/https claim'; }

# ── background updates ──────────────────────────────────────────────────────
G m1 "$H1/shop" autoupdate run > "$R/u1.log" 2>&1; [ "$(cat "$A/two.html" 2>/dev/null)" = two ] && ok 'autoupdate brings the commits of teammates to a workspace that follows no repositories' || { say_log "$R/u1.log"; fail 'autoupdate'; }
teammate "$ART" three 'echo three > shop/three.html'
echo mine > "$A/draft.html"
G m1 "$H1/shop" autoupdate run > "$R/u2.log" 2>&1
[ ! -e "$A/three.html" ] && [ "$(cat "$A/draft.html")" = mine ] && [ "$(git -C "$C1" rev-parse origin/main)" = "$(tip "$ART")" ] && ok 'with local changes it only fetches' || fail 'update with local changes'
line() { on "$1" node --input-type=module -e "const{artifactsStatusLine}=await import(process.argv[1]+'/src/org-artifacts.mjs');console.log(artifactsStatusLine(process.argv[2]))" "$SOURCE" "$2"; }
line m1 "$H1/shop" > "$R/line.log" 2>&1; grep -q '^artifacts: 1 new commit from teammates, not here yet (unpublished local changes in shop/; gojo artifacts publish' "$R/line.log" && ok 'the status line counts the commits that wait, and says what they wait for' || { say_log "$R/line.log"; fail 'status line'; }
sync m1 "$H1/shop" > "$R/w1.log" 2>&1; grep -q '1 new commit from teammates, not here yet: unpublished local changes in shop/; gojo artifacts publish' "$R/w1.log" && ok 'sync says so too' || { say_log "$R/w1.log"; fail 'sync is silent'; }
G m1 "$H1/shop" artifacts publish > "$R/p6.log" 2>&1 || { say_log "$R/p6.log"; fail 'publish on top of new commits'; }
[ "$(cat "$A/three.html")" = three ] && [ "$(at "$ART" shop/draft.html)" = mine ] && [ "$(line m1 "$H1/shop")" = null ] && ok 'a publish puts the folder on top of them and brings them in' || { say_log "$R/p6.log"; fail 'publish did not catch up'; }

# An agent writes a file between the check for local changes and the update. In a
# sparse checkout Git itself would write over it.
teammate "$ART" clash 'echo theirs > shop/clash.html; echo four > shop/four.html'
echo "echo written-by-agent > '$A/clash.html'" > "$R/hook"
HOOK=$R/hook HOOK_AT=--numstat G m1 "$H1/shop" autoupdate run > "$R/u3.log" 2>&1
[ -f "$R/hook.ran" ] || fail 'the hook did not run, so the next check would prove nothing'
[ "$(cat "$A/clash.html")" = written-by-agent ] && [ ! -e "$A/four.html" ] && ok 'a file written during a background update is never overwritten' || fail 'update overwrote a file'
rm "$A/clash.html"
G m1 "$H1/shop" autoupdate run; [ "$(cat "$A/clash.html")" = theirs ] || fail 'update after the clash'
# The same for a file Git ignores, which a plain fast-forward would write over.
teammate "$ART" ignore "echo '*.tmp' > shop/.gitignore"
G m1 "$H1/shop" autoupdate run; [ -f "$A/.gitignore" ] || fail 'ignore file did not arrive'
echo local-notes > "$A/notes.tmp"
teammate "$ART" 'adds an ignored file' 'echo theirs > shop/notes.tmp; git add -f shop/notes.tmp'
G m1 "$H1/shop" autoupdate run
[ "$(git -C "$C1" rev-parse origin/main)" = "$(tip "$ART")" ] && [ "$(cat "$A/notes.tmp")" = local-notes ] && ok 'nor is a local file that Git ignores' || fail 'ignored file overwritten by the update'
way="shop/notes.tmp is in the way, and Git ignores it; gojo artifacts take shop/notes.tmp brings the team's version and keeps a copy of yours, then run gojo artifacts publish"
sync m1 "$H1/shop" > "$R/w2.log" 2>&1; line m1 "$H1/shop" > "$R/w3.log" 2>&1; G m1 "$H1/shop" artifacts status > "$R/w4.log" 2>&1; G m1 "$H1/shop" doctor --offline > "$R/w5.log" 2>&1
grep -q "$way" "$R/w2.log" && grep -q "$way" "$R/w3.log" && grep -q "$way" "$R/w4.log" && grep -q "$way" "$R/w5.log" && ok 'sync, the status line, artifacts status and doctor name a file that is in the way' || { for n in 2 3 4 5; do say_log "$R/w$n.log"; done; fail 'file in the way not named'; }
echo more > "$A/more.html"
G m1 "$H1/shop" artifacts publish > "$R/p7.log" 2>&1 || { say_log "$R/p7.log"; fail 'publish with an ignored file in the way'; }
[ "$(cat "$A/notes.tmp")" = local-notes ] && [ "$(at "$ART" shop/notes.tmp)" = theirs ] && [ "$(at "$ART" shop/more.html)" = more ] && grep -q "not all here yet: $way" "$R/p7.log" && ok 'a publish leaves it too, and says what keeps the rest out' || { say_log "$R/p7.log"; at "$ART" shop/notes.tmp; fail 'ignored file and publish'; }
G m1 "$H1/shop" artifacts publish > "$R/p8.log" 2>&1; grep -q 'nothing to publish' "$R/p8.log" && [ "$(at "$ART" shop/notes.tmp)" = theirs ] && ok "the next publish does not take the teammate's file for deleted" || { say_log "$R/p8.log"; fail 'phantom deletion'; }
G m1 "$H1/shop" artifacts take shop/notes.tmp > "$R/s4b.log" 2>&1; G m1 "$H1/shop" artifacts publish > "$R/s5.log" 2>&1; [ "$(cat "$A/notes.tmp" 2>/dev/null)" = theirs ] && [ "$(cat "$C1"/.git/gojo-kept/*/shop/notes.tmp)" = local-notes ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'the way out that the message gives brings the rest in' || { say_log "$R/s5.log"; git -C "$C1" status; fail 'recover'; }

# Files that make place for others: a new spelling, a file that becomes a folder, and back.
mkdir -p "$R/none"; teammate "$ART" shapes 'echo r > shop/Case.html; echo c > shop/Case2.html; echo f > shop/tofolder; mkdir shop/tofile; echo d > shop/tofile/y'
G m1 "$H1/shop" autoupdate run; [ -f "$A/tofile/y" ] || fail 'shapes fixture'
teammate "$ART" reshape 'git mv shop/Case.html shop/case.html; git mv shop/Case2.html shop/case2.html; echo changed > shop/case2.html; git rm -q shop/tofolder shop/tofile/y; mkdir shop/tofolder; echo in > shop/tofolder/y; echo flat > shop/tofile'
G m1 "$H1/shop" autoupdate run
[ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && [ -z "$(git -C "$C1" status --porcelain)" ] && [ "$(ls "$A" | grep -i '^case' | tr '\n' ' ')" = 'case.html case2.html ' ] && [ "$(cat "$A/case.html" "$A/case2.html" "$A/tofolder/y" "$A/tofile" | tr '\n' ' ')" = 'r changed in flat ' ] && ok 'renames in case only, and files that become folders and back, arrive' || { git -C "$C1" status --short; ls -R "$A"; fail 'reshape'; }
G m1 "$H1/shop" artifacts publish > "$R/sh.log" 2>&1; grep -q 'nothing to publish' "$R/sh.log" && ok 'and are not published as deletions' || { say_log "$R/sh.log"; fail 'reshape publish'; }
# When the new file cannot come after all, the removed one is put back.
teammate "$ART" back 'git rm -q shop/tofolder/y; echo flat2 > shop/tofolder'
echo 'echo agent > "$R/m1/home/gojo/acme/artifacts/shop/tofolder/mine.txt"' > "$R/hook"
HOOK=$R/hook HOOK_AT=--numstat G m1 "$H1/shop" autoupdate run
[ "$(cat "$A/tofolder/y")" = in ] && [ "$(cat "$A/tofolder/mine.txt")" = agent ] && [ "$(git -C "$C1" status --porcelain)" = '?? shop/tofolder/mine.txt' ] && ok 'a move that cannot be finished is taken back' || { git -C "$C1" status --short; ls -R "$A/tofolder"; fail 'undo'; }
rm "$A/tofolder/mine.txt"; G m1 "$H1/shop" autoupdate run; [ "$(cat "$A/tofolder")" = flat2 ] || fail 'move after the undo'
# Nothing leads a new file out of the clone: not a local link, not a name in the repository.
ln -s "$R/none" "$A/out"; echo 'out' >> "$C1/.git/info/exclude"; teammate "$ART" through 'mkdir shop/out; echo x > shop/out/x.html'
G m1 "$H1/shop" autoupdate run; [ -z "$(ls "$R/none")" ] && [ -L "$A/out" ] && [ "$(git -C "$C1" rev-parse HEAD)" != "$(tip "$ART")" ] && ok 'a new file does not follow a local link' || { ls -la "$A/out" "$R/none"; fail 'written through a link'; }
rm "$A/out"; G m1 "$H1/shop" autoupdate run; [ -f "$A/out/x.html" ] || fail 'update without the link'
good=$(tip "$ART"); before=$(git -C "$C1" rev-parse HEAD)
crafted=$(node -e '
const { execFileSync } = require("child_process"), dir = process.argv[1];
const git = (args, input) => execFileSync(process.env.REAL_GIT, ["-C", dir, ...args], { input }).toString().trim();
const blob = git(["hash-object", "-w", "--stdin"], "evil");
const tree = (entries) => git(["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat(entries.flatMap(([mode, name, oid]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(oid, "hex")])));
let t = tree([["100644", "evil.html", blob]]); t = tree([["40000", "..", t]]); t = tree([["40000", "..", t]]); t = tree([["40000", "shop", t]]);
console.log(git(["commit-tree", t, "-p", "main", "-m", "crafted"]));' "$ART") && git -C "$ART" update-ref refs/heads/main "$crafted"
G m1 "$H1/shop" autoupdate run; [ "$(git -C "$C1" rev-parse origin/main)" = "$crafted" ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$before" ] && [ ! -e "$H1/evil.html" ] && [ ! -e "$C1/evil.html" ] && [ ! -e "$H1/../evil.html" ] && ok 'nor a name with .. in it' || { git -C "$C1" log --oneline -2; fail 'crafted name'; }
git -C "$ART" update-ref refs/heads/main "$good"; G m1 "$H1/shop" autoupdate run; [ "$(git -C "$C1" status --porcelain)" = '' ] || fail 'state after the crafted commit'

# More than fits in memory at once: five new files of 110 MiB (one content, so there is little to copy).
big=$(head -c 115343360 /dev/zero | git -C "$ART" hash-object -w --stdin); (export GIT_INDEX_FILE=$R/big.index; cd "$ART" && git read-tree main && for i in 1 2 3 4 5; do printf '100644 %s\tshop/big%s.bin\n' "$big" $i; done | git update-index --index-info && git update-ref refs/heads/main "$(git commit-tree "$(git write-tree)" -p main -m big)")
G m1 "$H1/shop" autoupdate run; [ "$(cat "$A"/big*.bin | wc -c | tr -d ' ')" = 576716800 ] && [ "$(git -C "$C1" rev-parse HEAD)" = "$(tip "$ART")" ] && ok 'an update with more than 512 MiB of new files arrives' || { ls -l "$A" | grep big; fail 'large update'; }
teammate "$ART" small 'git rm -q shop/big*.bin'; G m1 "$H1/shop" autoupdate run; [ ! -e "$A/big1.bin" ] || fail 'large files removed'

# The lock: a background run does not wait for a publish. Never a prompt.
teammate "$ART" five 'echo five > shop/five.html'
on m1 node --input-type=module -e "
const { withCloneLock } = await import(process.argv[1] + '/src/org-artifacts-clone.mjs');
const { spawnSync } = await import('node:child_process');
withCloneLock(process.argv[2], () => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [process.argv[1] + '/gojo.mjs', 'autoupdate', 'run', '--workspace', process.argv[3]]);
  console.log(r.status === 0 && Date.now() - started < 30000 ? 'skipped' : 'waited');
});" "$SOURCE" "$C1" "$H1/shop" > "$R/lock.log" 2>&1
grep -qx skipped "$R/lock.log" && [ ! -e "$A/five.html" ] && ok 'a background update skips a clone that another gojo is using' || { say_log "$R/lock.log"; fail 'lock'; }
echo 'echo "prompt=${GIT_TERMINAL_PROMPT:-unset}" > "$R/env.log"' > "$R/hook"
HOOK=$R/hook HOOK_AT=fetch G m1 "$H1/shop" autoupdate run
grep -qx 'prompt=0' "$R/env.log" && [ -f "$A/five.html" ] && ok 'the background fetch cannot ask for credentials' || { cat "$R/env.log"; fail 'prompt'; }

# A session start starts the same update when it is due.
teammate "$ART" six 'echo six > shop/six.html'
echo '{"hook_event_name":"SessionStart","source":"startup","session_id":"s","cwd":"'"$H1/shop"'"}' | (cd "$H1/shop" && on m1 node "$SOURCE/gojo.mjs" hook session-start) > "$R/hook-out.log" 2>&1
for _ in $(seq 1 150); do [ -f "$A/six.html" ] && break; sleep 0.2; done
[ -f "$A/six.html" ] && ok 'a session start updates the artifacts in the background' || { say_log "$R/hook-out.log"; fail 'session start'; }

# ── the gateway's address under the organization's name ─────────────────────
BASE=http://127.0.0.1:$GOJO_MCP_PORT; OWN=$BASE/profile/acme/artifacts
G m1 "$H1/shop" artifacts status > "$R/g1.log" 2>&1; grep -Fq "shared url: $OWN/shop/ (all of acme on this machine: $OWN/)" "$R/g1.log" && ok 'artifacts status names the address of the shared folder' || { say_log "$R/g1.log"; fail 'status address'; }
mkdir -p "$R/m1/odd/artifacts"; echo '{"schemaVersion":1}' > "$R/m1/odd/domain.json"
G m1 "$R/m1/odd" artifacts status > "$R/g0.log" 2>&1 && ! grep -q 'shared' "$R/g0.log" && ok 'status still works where domain.json is not complete' || { say_log "$R/g0.log"; fail 'status with an incomplete domain.json'; }
G m1 "$H1/shop" artifacts up > "$R/g2.log" 2>&1 || { say_log "$R/g2.log"; fail 'artifacts up'; }
G m1 "$H1/shop" artifacts open > "$R/g3.log" 2>&1 || { say_log "$R/g3.log"; fail 'artifacts open'; }
token=$(find "$R/m1/state" -type f -name token | head -1)
[ -s "$R/opened.log" ] && grep -Fq "the same folder is at $OWN/shop/" "$R/g3.log" && [ "$(curl -s --max-time 10 -H "Authorization: Bearer $(cat "$token")" "$OWN/shop/two.html")" = two ] && ok 'artifacts open names it too, and the gateway serves the folder there' || { say_log "$R/g3.log"; fail 'open address'; }
G m1 "$H1/shop" artifacts down > /dev/null 2>&1

finish org-artifacts 44
