#!/bin/bash
# The organization's artifacts repository, part 3: claims, links gojo makes or
# leaves alone, browse, status, open, doctor, workspaces with a repository of
# their own, servers without partial clones.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/org-artifacts-lib.sh" || exit 1

start_shop; start_platform
workspace m2 "$H2/shop" "$SHOP_HTTPS" "$URL"
sync m2 "$H2/shop" > "$R/start.log" 2>&1 || { say_log "$R/start.log"; fail 'start: sync shop on the second machine'; }

# ── claims ──────────────────────────────────────────────────────────────────
workspace m2 "$H2/other" git@git.example.com:acme/other-space.git "$URL" '{"folder":"platform"}'
sync m2 "$H2/other" > "$R/o1.log" 2>&1 || { say_log "$R/o1.log"; fail 'sync with a taken folder'; }
[ ! -L "$H2/other/artifacts" ] && [ -d "$H2/other/artifacts" ] && grep -q 'belongs to another workspace' "$R/o1.log" && ok 'a folder another repository claimed is not linked; artifacts stay local' || { say_log "$R/o1.log"; fail 'taken folder'; }
G m2 "$H2/other" doctor --offline > "$R/o2.log" 2>&1 && fail 'doctor passed with a taken folder'; grep -q 'platform/ belongs to another workspace' "$R/o2.log" && [ "$(json "$C2/.git/gojo-workspaces.json" .folders.platform)" = undefined ] && ok 'doctor reports the claim, and the folder is not recorded as its own' || { say_log "$R/o2.log"; fail 'doctor claim'; }
t=$(tip "$ART"); G m2 "$H2/other" artifacts publish > "$R/o3.log" 2>&1 && fail 'published into a claimed folder'; [ "$(tip "$ART")" = "$t" ] && grep -q 'nothing was published' "$R/o3.log" && ok 'and publish refuses' || { say_log "$R/o3.log"; fail 'publish into a claimed folder'; }
# Two people claim one folder at the same moment: one wins, the other is refused.
workspace m1 "$H1/raceone" git@git.example.com:acme/one.git "$URL" '{"folder":"fresh"}'; workspace m2 "$H2/racetwo" git@git.example.com:acme/two.git "$URL" '{"folder":"fresh"}'
sync m1 "$H1/raceone" > /dev/null 2>&1; sync m2 "$H2/racetwo" > /dev/null 2>&1; [ -L "$H1/raceone/artifacts" ] && [ -L "$H2/racetwo/artifacts" ] || fail 'race fixture'
echo 1 > "$H1/raceone/artifacts/one.html"; echo 2 > "$H2/racetwo/artifacts/two.html"
{ declare -f on G; echo "G m2 '$H2/racetwo' artifacts publish"; } > "$R/hook"
HOOK=$R/hook HOOK_AT=push G m1 "$H1/raceone" artifacts publish > "$R/cr.log" 2>&1; rc=$?
[ $rc -ne 0 ] && grep -q 'belongs to another workspace' "$R/cr.log" && [ "$(at "$ART" fresh/two.html)" = 2 ] && [ -z "$(at "$ART" fresh/one.html)" ] && [ "$(cat "$H1/raceone/artifacts/one.html")" = 1 ] && ok 'a race for one folder ends with one owner and a refusal' || { say_log "$R/cr.log"; say_log "$R/hook.log"; fail 'claim race'; }
teammate "$ART" 'break the index' 'echo "[1" > .gojo-artifacts.json'
echo z > "$A/z.html"; refused 'a malformed index stops publishing' 'not valid JSON'
cp "$C1/.git/gojo-workspaces.json" "$R/owners"; cp "$S" "$R/settings"
rm "$A/z.html"; sync m1 "$H1/shop" > "$R/mi.log" 2>&1; echo z > "$A/z.html"
cmp -s "$R/owners" "$C1/.git/gojo-workspaces.json" && cmp -s "$R/settings" "$S" && [ -L "$A" ] && grep -q 'not valid JSON' "$R/mi.log" && ok 'and takes no folder, link or setting from the workspaces here' || { say_log "$R/mi.log"; diff "$R/owners" "$C1/.git/gojo-workspaces.json"; diff "$R/settings" "$S"; fail 'malformed index and sync'; }
teammate "$ART" 'index of another kind' 'echo "{\"folders\":{\"shop\":{\"x\":1},\"__proto__\":\"y\"}}" > .gojo-artifacts.json'; refused 'an unreadable claim belongs to nobody here' 'claim is unreadable'
teammate "$ART" repair '"$REAL_GIT" show HEAD~2:.gojo-artifacts.json > .gojo-artifacts.json'; G m1 "$H1/shop" artifacts publish > "$R/x.log" 2>&1 || { say_log "$R/x.log"; fail 'publish after the repair'; }

cat > "$R/keys.mjs" <<'JS'
import assert from 'node:assert/strict';
const { repositoryKey: key, plain } = await import(`${process.argv[2]}/src/org-artifacts-clone.mjs`);
const same = (...urls) => urls.forEach((url) => assert.equal(key(url), key(urls[0]), url));
same('git@git.example.com:Acme/Shop.git', 'ssh://git@git.example.com:2222/acme/shop', 'https://git.example.com/acme/shop.git', 'https://user:pw@git.example.com/acme/shop/');
same('git@ssh.dev.azure.com:v3/acme/proj%20one/shop', 'https://acme@dev.azure.com/acme/proj%20one/_git/shop', 'https://acme.visualstudio.com/DefaultCollection/proj%20one/_git/shop');
same('git@github.com:acme/shop.git', 'ssh://git@ssh.github.com:443/acme/shop.git');
same('ssh://git@git.example.com:7999/acme/shop.git', 'https://git.example.com/scm/acme/shop.git', 'https://git.example.com/bitbucket/scm/acme/shop.git');
assert.notEqual(key('git@git.example.com:acme/shop.git'), key('git@git.example.org:acme/shop.git'));
for (const bad of [null, 7, '', '--upload-pack=x', 'ext::sh -c x', {}]) assert.equal(key(bad), null, String(bad));
assert.ok(!key('https://user:pw@git.example.com/acme/shop').includes('pw'));
assert.ok(!/[\x00-\x1f]/.test(plain('a\x1b[31m\nb')));
JS
on m1 node "$R/keys.mjs" "$SOURCE" && ok 'the addresses of one repository compare equal, whatever their form' || fail 'repository keys'

# ── addresses that only one computer understands ────────────────────────────
workspace m3 "$H3/acme/mate" git@git-work:acme/shop-space.git "$URL" '{"folder":"shop"}'; sync m3 "$H3/acme/mate" > "$R/ad1.log" 2>&1
[ -L "$H3/acme/mate/artifacts" ] && ok 'a host alias of ~/.ssh/config leads to the folder of the workspace' || { say_log "$R/ad1.log"; fail 'ssh alias'; }
workspace m3 "$H3/acme/aliased" git@git.example.com-work:acme/aliased.git "$URL"; sync m3 "$H3/acme/aliased" > /dev/null 2>&1; echo a > "$H3/acme/aliased/artifacts/a.html"
G m3 "$H3/acme/aliased" artifacts publish > "$R/ad2.log" 2>&1; at "$ART" .gojo-artifacts.json > "$R/index.json"; [ "$(json "$R/index.json" .folders.aliased)" = https://git.example.com/acme/aliased ] && ok 'a claim is written with the real address, not with the alias' || { say_log "$R/ad2.log"; cat "$R/index.json"; fail 'alias in a claim'; }
workspace m3 "$H3/acme/moved" git@moved.example.com:acme/moved.git "$URL"; sync m3 "$H3/acme/moved" > /dev/null 2>&1; echo m > "$H3/acme/moved/artifacts/m.html"
G m3 "$H3/acme/moved" artifacts publish > "$R/ad6.log" 2>&1; at "$ART" .gojo-artifacts.json > "$R/index.json"; workspace m2 "$H2/moved" https://moved.example.com/acme/moved.git "$URL"; sync m2 "$H2/moved" > "$R/ad7.log" 2>&1
[ "$(json "$R/index.json" .folders.moved)" = https://moved.example.com/acme/moved ] && [ -L "$H2/moved/artifacts" ] && ok 'a full host name is written as it stands, also when ~/.ssh/config sends it to another host' || { say_log "$R/ad6.log"; say_log "$R/ad7.log"; cat "$R/index.json"; fail 'HostName of one member in a claim'; }
on m3 git config --global url."git@git.example.com:".insteadOf ge:; git -C "$H3/acme/mate" remote set-url origin ge:acme/shop-space.git; rm "$H3/acme/mate/artifacts"; sync m3 "$H3/acme/mate" > "$R/ad3.log" 2>&1
[ -L "$H3/acme/mate/artifacts" ] && ok 'so does an address that Git rewrites (insteadOf)' || { say_log "$R/ad3.log"; fail 'insteadOf'; }
workspace m3 "$H3/acme/short" git@nowhere:acme/short.git "$URL"; sync m3 "$H3/acme/short" > /dev/null 2>&1; echo s > "$H3/acme/short/artifacts/s.html"; t=$(tip "$ART")
G m3 "$H3/acme/short" artifacts publish > "$R/ad4.log" 2>&1 && fail 'a claim for a host without a dot'; [ "$(tip "$ART")" = "$t" ] && grep -q 'only this computer understands' "$R/ad4.log" && ok 'a host without a dot is never written into the index' || { say_log "$R/ad4.log"; fail 'short host'; }
git -C "$H3/acme/mate" remote set-url origin git@nowhere:acme/shop-space.git; G m3 "$H3/acme/mate" artifacts publish > "$R/ad5.log" 2>&1; grep -q 'may be an alias' "$R/ad5.log" && ok 'the refusal says that an address may be an alias' || { say_log "$R/ad5.log"; fail 'alias hint'; }

# ── links gojo makes and leaves alone ───────────────────────────────────────
OLD="$R/m1/old place/legacy"
workspace m1 "$OLD" git@git.example.com:acme/legacy.git "$URL"
sync m1 "$OLD" > "$R/l1.log" 2>&1
[ "$(readlink "$OLD/artifacts")" = ../../home/gojo/acme/artifacts/legacy ] && [ "$(cd "$OLD/artifacts" && pwd -P)" = "$C1/legacy" ] && ok 'a workspace somewhere else gets a relative link that leads there' || { say_log "$R/l1.log"; fail 'legacy link'; }
leaves() { # <name> <label> <pattern> <shell to prepare artifacts>
  local ws=$H1/$1; workspace m1 "$ws" "git@git.example.com:acme/$1.git" "$URL"; (cd "$ws" && eval "$4") || fail "prepare $1"
  ls -lR "$ws/artifacts" > "$R/ls1" 2>&1; sync m1 "$ws" > "$R/l2.log" 2>&1; ls -lR "$ws/artifacts" > "$R/ls2" 2>&1
  cmp -s "$R/ls1" "$R/ls2" && grep -Eq "$3" "$R/l2.log" && ok "$2" || { say_log "$R/l2.log"; diff "$R/ls1" "$R/ls2"; fail "$2"; }
}
leaves full 'local files in artifacts/ are never replaced; sync says what to do' 'has local files' 'mkdir artifacts; echo x > artifacts/mine.html'
"$REAL_GIT" init -q "$R/sub"; git -C "$R/sub" commit -q --allow-empty -m x
leaves submod 'nor is a submodule' 'tracked by the workspace repository' "git submodule --quiet add '$R/sub' artifacts"
leaves foreign "nor is somebody else's link" 'link gojo did not make' 'mkdir elsewhere; echo x > elsewhere/f; ln -s elsewhere artifacts'

# Another folder name: the old link goes, its files stay in the clone.
edit "$OLD/domain.json" 'd.artifacts={folder:"legacy-two"}'
echo l > "$C1/legacy/l.html"
start() { echo "{\"hook_event_name\":\"SessionStart\",\"source\":\"startup\",\"session_id\":\"s\",\"cwd\":\"$1\"}" | (cd "$1" && GOJO_AUTO_UPDATE_MINUTES=0 on m1 node "$SOURCE/gojo.mjs" hook session-start) 2>&1; }
before_sync() { # <label>: between the pull and the sync, commands and sessions work with the link that is there
  start "$OLD" > "$R/bs1.log"; G m1 "$OLD" status > "$R/bs2.log" 2>&1 || { say_log "$R/bs2.log"; fail "$1: status"; }
  grep -q 'Rules: see the gojo section' "$R/bs1.log" && grep -q "artifacts still leads to $C1/legacy, .*run gojo sync" "$R/bs1.log" && grep -q "still leads to $C1/legacy" "$R/bs2.log" && [ "$(G m1 "$OLD" artifacts path)" = "$OLD/artifacts" ] && ok "$1" || { say_log "$R/bs1.log"; say_log "$R/bs2.log"; fail "$1"; }
}
before_sync 'until the next sync, commands and the session start work with the old link, and say what to do'
G m1 "$OLD" artifacts publish > "$R/l3.log" 2>&1 && fail 'published through the old link'; grep -q "nothing was published: artifacts still leads to .*this workspace's folder is $C1/legacy-two now; run gojo sync" "$R/l3.log" && ok 'a publish waits for the sync' || { say_log "$R/l3.log"; fail 'publish through the old link'; }
cp "$OLD/.gojo/profiles/acme/gojo.json" "$R/acme.json"; edit "$OLD/.gojo/profiles/acme/gojo.json" 'delete d.artifacts'; before_sync 'also when the environment declares no repository any more'
G m1 "$OLD" doctor --offline > "$R/bs3.log" 2>&1 && fail 'doctor passed with an old link'; grep -q "FAIL artifacts: artifacts still leads to" "$R/bs3.log" && ok 'doctor says so as well' || { say_log "$R/bs3.log"; fail 'doctor and the old link'; }
# A pulled artifacts.repo: the link must not be taken for the submodule.
cp "$OLD/domain.json" "$R/old-domain.json"; edit "$OLD/domain.json" "d.artifacts={repo:'$R/sub'}"; h=$(git -C "$C1" rev-parse HEAD)
before_sync 'and when domain.json names a repository of its own'
G m1 "$OLD" publish --apply > "$R/bs4.log" 2>&1 && fail 'gojo publish took the link for a submodule'; grep -q 'artifacts still leads to .*run gojo sync' "$R/bs4.log" && ! git -C "$OLD" rev-parse -q --verify HEAD > /dev/null && [ "$(git -C "$C1" rev-parse HEAD)" = "$h" ] && ok 'gojo publish waits for the sync then' || { say_log "$R/bs4.log"; fail 'gojo publish and the old link'; }
cp "$R/old-domain.json" "$OLD/domain.json"; cp "$R/acme.json" "$OLD/.gojo/profiles/acme/gojo.json"
# What sync recorded is a file in the workspace: a repository could bring one, with a link to anywhere.
mkdir -p "$R/private"; cp "$OLD/.gojo/state/artifacts.json" "$R/state.json"; rm "$OLD/artifacts"; ln -s "$R/private" "$OLD/artifacts"; edit "$OLD/.gojo/state/artifacts.json" "d.target='$R/private'"
G m1 "$OLD" artifacts path > "$R/l6.log" 2>&1 && fail 'a link to another place was accepted'; grep -q 'symbolic link' "$R/l6.log" && ok 'a recorded link that leads out of an artifacts clone is refused' || { say_log "$R/l6.log"; fail 'forged record'; }
rm "$OLD/artifacts"; ln -s ../../home/gojo/acme/artifacts/legacy "$OLD/artifacts"; cp "$R/state.json" "$OLD/.gojo/state/artifacts.json"
sync m1 "$OLD" > "$R/l4.log" 2>&1 || { say_log "$R/l4.log"; fail 'sync after a rename'; }
L=$(json "$OLD/.claude/settings.local.json" .permissions.additionalDirectories)
[ "$(cd "$OLD/artifacts" && pwd -P)" = "$C1/legacy-two" ] && [ -f "$C1/legacy/l.html" ] && [ "$L" = "[\"$C1/legacy-two\"]" ] && ok 'after artifacts.folder changes, sync moves the link and the working folder, and keeps the old files' || { say_log "$R/l4.log"; echo "$L"; fail 'rename'; }
left="1 file in $C1/legacy was never published, and this workspace does not use that folder any more"
grep -A1 "$left" "$R/l4.log" | grep -q -- '- legacy/l.html$' && G m1 "$OLD" doctor --offline > "$R/l7.log" 2>&1; grep -A3 'in the clone at .* cannot be published' "$R/l7.log" | grep -q -- '- legacy/l.html$' && ok 'sync and doctor name the unpublished files in the old folder' || { say_log "$R/l4.log"; say_log "$R/l7.log"; fail 'files left behind without a word'; }
teammate "$ART" 'in the left folder' 'mkdir -p legacy; echo theirs > legacy/l.html'; G m1 "$H1/shop" artifacts publish > "$R/l10.log" 2>&1
grep -q "not all here yet: legacy/l.html is in the way in $C1; move it aside, then run gojo sync" "$R/l10.log" && ok 'nobody is told to publish a file whose folder no workspace has' || { say_log "$R/l10.log"; fail 'advice for a folder without a workspace'; }
rm "$C1/legacy/l.html"; echo n > "$OLD/artifacts/n.html"; edit "$OLD/.gojo/profiles/acme/gojo.json" 'delete d.artifacts'; sync m1 "$OLD" > "$R/l8.log" 2>&1
grep -A1 "1 file in $C1/legacy-two was never published" "$R/l8.log" | grep -q -- '- legacy-two/n.html$' && [ ! -L "$OLD/artifacts" ] && ok 'the same when the environment declares no repository any more' || { say_log "$R/l8.log"; fail 'files left behind without a repository'; }
rm "$C1/legacy-two/n.html"; cp "$R/acme.json" "$OLD/.gojo/profiles/acme/gojo.json"; sync m1 "$OLD" > "$R/l9.log" 2>&1; [ -L "$OLD/artifacts" ] || { say_log "$R/l9.log"; fail 'declared again'; }
# The clone is gone: sync makes it again.
mv "$C2" "$R/c2-gone"; sync m2 "$H2/shop" > "$R/l5.log" 2>&1 || { say_log "$R/l5.log"; fail 'sync without the clone'; }
[ "$(cat "$H2/shop/artifacts/more.html" 2>/dev/null)" = more ] && ok 'a clone that is gone is made again' || { say_log "$R/l5.log"; fail 'clone again'; }

# ── browse ──────────────────────────────────────────────────────────────────
G m2 "$H2/shop" artifacts browse platform > "$R/w1.log" 2>&1; [ "$(cat "$C2/platform/plan.html" 2>/dev/null)" = p ] && ok "browse adds another workspace's folder" || { say_log "$R/w1.log"; fail 'browse'; }
sync m2 "$H2/shop" > /dev/null 2>&1; [ -f "$C2/platform/plan.html" ] && ok 'a sync keeps it' || fail 'browsed folder dropped by sync'
G m2 "$H2/shop" artifacts browse nothere > "$R/w2.log" 2>&1 && fail 'browse of an unknown folder'; grep -q 'have no folder nothere' "$R/w2.log" && ok 'browse only adds a folder that exists' || { say_log "$R/w2.log"; fail 'browse unknown'; }
G m2 "$H2/shop" artifacts browse ../x > "$R/w3.log" 2>&1 && fail 'browse of a path'; grep -q 'the folder' "$R/w3.log" && ok 'browse refuses a path' || { say_log "$R/w3.log"; fail 'browse path'; }
G m2 "$H2/shop" artifacts browse shop --remove > "$R/w4.log" 2>&1 && fail 'removed the own folder'; [ -f "$C2/shop/more.html" ] && grep -q 'it stays' "$R/w4.log" && ok "--remove refuses the workspace's own folder" || { say_log "$R/w4.log"; fail 'own folder removed'; }
echo l > "$C2/platform/local.html"; G m2 "$H2/shop" artifacts browse platform --remove > "$R/w5.log" 2>&1 && fail 'removed local files'; [ -f "$C2/platform/local.html" ] && grep -q 'local.html' "$R/w5.log" && ok '--remove refuses a folder with local changes' || { say_log "$R/w5.log"; fail 'remove with changes'; }
rm "$C2/platform/local.html"; G m2 "$H2/shop" artifacts browse platform --remove > "$R/w6.log" 2>&1; [ ! -e "$C2/platform" ] && [ -f "$C2/shop/more.html" ] && ok '--remove takes it out again' || { say_log "$R/w6.log"; fail 'remove'; }
G m1 "$H1/shop" artifacts browse platform --remove > "$R/w7.log" 2>&1 && fail "removed another workspace's folder"; grep -q 'it stays' "$R/w7.log" && [ -d "$C1/platform" ] && ok '--remove refuses the folder of another workspace on this machine' || { say_log "$R/w7.log"; fail 'remove of a neighbour'; }

# ── status, show, doctor ────────────────────────────────────────────────────
G m1 "$H1/shop" artifacts status > "$R/t1.log" 2>&1; grep -q 'nothing to publish' "$R/t1.log" && grep -q "artifacts -> $C1/shop" "$R/t1.log" && ok 'artifacts status describes the shared folder' || { say_log "$R/t1.log"; fail 'status'; }
G m1 "$H1/shop" artifacts show > "$R/t2.log" 2>&1; grep -q 'the artifacts of acme' "$R/t2.log" && ok 'and so does show' || { say_log "$R/t2.log"; fail 'show'; }
G m1 "$H1/shop" doctor --offline > "$R/d1.log" 2>&1 || { say_log "$R/d1.log"; fail 'doctor on a healthy workspace'; }
grep -q "artifacts: artifacts -> $C1/shop" "$R/d1.log" && ok 'doctor finds nothing wrong' || { say_log "$R/d1.log"; fail 'doctor'; }
profile "$H1/shop" "file://$R/another.git" acme-qa
G m1 "$H1/shop" doctor --offline > "$R/d2.log" 2>&1 && fail 'doctor passed with two repositories'; grep -q 'environments of acme declare different artifacts repositories' "$R/d2.log" && ok 'two environments of one organization with different repositories fail doctor' || { say_log "$R/d2.log"; fail 'doctor environments'; }
rm -r "$H1/shop/.gojo/profiles/acme-qa"
rm "$A"; G m1 "$H1/shop" doctor --offline > "$R/d3.log" 2>&1 && fail 'doctor passed without the link'; grep -q 'not linked' "$R/d3.log" && ok 'a missing link fails doctor' || { say_log "$R/d3.log"; fail 'doctor link'; }
sync m1 "$H1/shop" > /dev/null 2>&1; [ -L "$A" ] && ok 'and sync makes it again' || fail 'relink'
grep -vx '/artifacts' "$H1/shop/.gitignore" > "$R/gi" && cp "$R/gi" "$H1/shop/.gitignore"
G m1 "$H1/shop" doctor --offline > "$R/d4.log" 2>&1; rc=$?; [ $rc -eq 0 ] && grep -q '.gitignore has no line /artifacts, though Git ignores' "$R/d4.log" && ok 'a missing .gitignore line is a warning while Git ignores the path anyway' || { say_log "$R/d4.log"; fail 'gitignore row'; }
sync m1 "$H1/shop" > /dev/null 2>&1; grep -qx /artifacts "$H1/shop/.gitignore" && ok 'and sync writes it' || fail 'gitignore line'
workspace m3 "$H3/acme" git@git.example.com:acme/root.git "$URL"
sync m3 "$H3/acme" > "$R/d5.log" 2>&1; G m3 "$H3/acme" doctor --offline > "$R/d6.log" 2>&1; grep -q 'is a workspace itself' "$R/d6.log" && [ -d "$H3/acme/artifacts" ] && [ ! -L "$H3/acme/artifacts" ] && ok "an older workspace in the organization's place is reported, and keeps local artifacts" || { say_log "$R/d6.log"; fail 'organization folder is a workspace'; }

# ── acme and ACME: one folder on a disk that ignores case ───────────────────
mkdir "$R/CaseProbe"
if [ -d "$R/caseprobe" ]; then
  ORG=ACME workspace m1 "$H1/caps" git@git.example.com:acme/caps.git "$URL"
  sync m1 "$H1/caps" > "$R/cs1.log" 2>&1 || { say_log "$R/cs1.log"; fail 'sync of the ACME workspace'; }
  owners() { json "$C1/.git/gojo-workspaces.json" '.folders'; }
  one=$(owners); sync m1 "$H1/shop" > "$R/cs2.log" 2>&1; two=$(owners)
  for list in "$one" "$two"; do [[ $list == *"\"shop\":[\"$H1/shop\"]"* && $list == *"\"caps\":[\"$H1/caps\"]"* ]] || { echo "$one"; echo "$two"; fail 'a workspace was dropped from the clone'; }; done
  [ "$(cd "$H1/caps/artifacts" && pwd -P)" = "$C1/caps" ] && ok 'profiles that say acme and ACME share one clone, and no workspace is dropped from it' || { say_log "$R/cs1.log"; fail 'ACME link'; }
  ORG=ACME profile "$H1/shop" "file://$R/another.git" acme-caps
  G m1 "$H1/shop" doctor --offline > "$R/cs3.log" 2>&1; grep -q 'declare different artifacts repositories.*acme-caps' "$R/cs3.log" && ok 'doctor compares their repositories too' || { say_log "$R/cs3.log"; fail 'doctor ACME'; }
  rm -r "$H1/shop/.gojo/profiles/acme-caps"
else
  ok 'profiles that say acme and ACME share one clone # skipped: this disk tells upper and lower case apart'
  ok 'doctor compares their repositories too # skipped: this disk tells upper and lower case apart'
fi

# ── a repository of its own (artifacts.repo), or none: as before ────────────
bare "$R/own.git"; teammate "$R/own.git" init 'echo own > own.html'
MAP=$R/m1/state/mcp/artifacts.json; mkdir -p "$(dirname "$MAP")"; echo '{"schemaVersion":1,"workspaces":[]}' > "$MAP"
G m1 "$H1/platform" artifacts set "$R/own.git" > "$R/n1.log" 2>&1 || { say_log "$R/n1.log"; fail 'set on a linked workspace'; }
grep -q "$H1/platform/artifacts" "$MAP" && ok "the gateway's list of folders follows when the link goes" || { cat "$MAP"; fail 'map not refreshed'; }
sync m1 "$H1/platform" > "$R/n2.log" 2>&1 || { say_log "$R/n2.log"; fail 'sync with artifacts.repo'; }
[ ! -L "$H1/platform/artifacts" ] && [ "$(cat "$H1/platform/artifacts/own.html")" = own ] && [ -f "$C1/platform/plan.html" ] && git -C "$H1/platform" ls-files -s artifacts | grep -q '^160000' && ok 'artifacts.repo opts out: a submodule of the workspace, and the shared files stay' || { say_log "$R/n2.log"; fail 'opt-out'; }
! grep -qxE '/artifacts/?' "$H1/platform/.gitignore" && ! grep -qxE '/artifacts/?' "$H1/platform/.git/info/exclude" && ok 'its submodule is not ignored' || { cat "$H1/platform/.gitignore"; fail 'stale ignore'; }
P=$H1/platform/.claude/settings.local.json
{ [ ! -e "$P" ] || ! grep -q "$C1/platform" "$P"; } && ok "the shared folder is no longer one of Claude's working folders" || { cat "$P"; fail 'stale working folder'; }
G m1 "$H1/platform" artifacts publish > "$R/n3.log" 2>&1 && fail 'publish with artifacts.repo'; grep -q 'its own artifacts repository' "$R/n3.log" && ok 'gojo artifacts publish is for the organization repository only' || { say_log "$R/n3.log"; fail 'publish text'; }
workspace m1 "$H1/plain" '' "$URL"; edit "$H1/plain/.gojo/profiles/acme/gojo.json" 'delete d.artifacts;delete d.organization'
sync m1 "$H1/plain" > "$R/n4.log" 2>&1; [ -d "$H1/plain/artifacts" ] && [ ! -L "$H1/plain/artifacts" ] && ! grep -qx /artifacts "$H1/plain/.gitignore" && [ "$(G m1 "$H1/plain" artifacts path)" = "$H1/plain/artifacts" ] && ok 'without a declared repository artifacts stay a local folder' || { say_log "$R/n4.log"; fail 'local only'; }

# ── a server without partial clones; gojo publish; Windows ──────────────────
export ORG=beta
bare "$R/nofilter.git" false; teammate "$R/nofilter.git" init 'mkdir -p shop other; echo x > shop/x.html; echo y > other/y.html'
workspace m3 "$H3/beta/shop" "$SHOP_SSH" "file://$R/nofilter.git"
sync m3 "$H3/beta/shop" > "$R/f1.log" 2>&1; echo z > "$H3/beta/shop/artifacts/z.html"
G m3 "$H3/beta/shop" artifacts publish > "$R/f2.log" 2>&1; [ "$(at "$R/nofilter.git" shop/z.html)" = z ] && [ -L "$H3/beta/shop/artifacts" ] && [ ! -e "$H3/beta/artifacts/other" ] && ok 'a server that does not support filters works too' || { say_log "$R/f1.log"; say_log "$R/f2.log"; fail 'no filter'; }
workspace m3 "$H3/beta/win" git@git.example.com:acme/win.git "file://$R/nofilter.git"
on m3 node --input-type=module -e "
Object.defineProperty(process, 'platform', { value: 'win32' });
const { syncOrganizationArtifacts } = await import(process.argv[1] + '/src/org-artifacts.mjs');
const { loadDomain } = await import(process.argv[1] + '/src/domain/load.mjs');
await syncOrganizationArtifacts(process.argv[2], loadDomain(process.argv[2]));
" "$SOURCE" "$H3/beta/win" > "$R/win.log" 2>&1
[ -d "$H3/beta/win/artifacts" ] && [ ! -L "$H3/beta/win/artifacts" ] && grep -q 'not available on Windows yet' "$R/win.log" && ok 'on Windows nothing is linked yet: local artifacts, and gojo says so' || { say_log "$R/win.log"; fail 'windows'; }
unset ORG
mkdir -p "$H1/shop/context" "$H1/shop/.gojo/state"; echo ctx > "$H1/shop/context/a.md"; echo '{}' > "$H1/shop/.gojo/state/x.json"
edit "$H1/shop/domain.json" 'd.context={source:"context"}'
G m1 "$H1/shop" publish > "$R/g1.log" 2>&1; grep -q 'context/a.md' "$R/g1.log" && ! grep -qE '\.gojo/state|report\.html' "$R/g1.log" && ok 'gojo publish takes the context folder, not local state and not what the link leads to' || { say_log "$R/g1.log"; fail 'gojo publish'; }

# ── two clones of one workspace repository on one machine ───────────────────
workspace m1 "$H1/twin" "$SHOP_HTTPS" "$URL" '{"folder":"shop"}'; sync m1 "$H1/twin" > "$R/tw1.log" 2>&1 || { say_log "$R/tw1.log"; fail 'sync of the second clone'; }
writes() { node -e 'console.log(JSON.stringify({hook_event_name:"PreToolUse",tool_name:"Write",tool_input:{file_path:process.argv[2],content:"x"},session_id:"s",cwd:process.argv[1]}))' "$1" "$2" | (cd "$1" && on m1 node "$SOURCE/gojo.mjs" hook pre-tool-use) 2>&1; }
[ -z "$(writes "$H1/twin" "$H1/twin/artifacts/r.html")" ] && [ -z "$(writes "$H1/shop" "$A/r.html")" ] && writes "$H1/twin" "$C1/legacy-two/r.html" | grep -q '"deny"' && ok 'an agent in either clone may write in the folder they share, and nowhere else there' || { writes "$H1/shop" "$A/r.html"; fail 'twins and the guard'; }
sync m1 "$H1/shop" > "$R/tw2.log" 2>&1; (cd "$A" && on m1 node "$SOURCE/gojo.mjs" artifacts path) > "$R/tw3.log" 2>&1; grep -qx "$A" "$R/tw3.log" && [ -z "$(writes "$H1/twin" "$H1/twin/artifacts/r.html")" ] && ok 'a command inside the folder acts on the clone that was synced last' || { say_log "$R/tw3.log"; fail 'twins: command'; }

finish org-artifacts-workspaces 61
