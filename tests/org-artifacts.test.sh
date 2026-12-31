#!/bin/bash
# The organization's artifacts repository: one shared clone per organization, a
# folder and a link per workspace, gojo artifacts publish|browse|path|status,
# background updates, claims and doctor. Two gojo homes play two people's
# machines. Every remote is a bare repository in a temp folder; workspace
# origins are addresses that are never contacted (ssh is a stub that logs).
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-orgart.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-orgart.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE R
export GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=protocol.file.allow GIT_CONFIG_VALUE_0=always GIT_CONFIG_KEY_1=init.defaultBranch GIT_CONFIG_VALUE_1=main
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
export GOJO_TITLE_LOOKUP=0
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_AGENT GOJO_FOLLOW GOJO_AUTO_UPDATE_MINUTES GOJO_FOLLOW_SOURCE GIT_SSH HOOK HOOK_AT HOOK_ALWAYS

mkdir -p "$R/bin"
printf '#!/bin/sh\necho "$*" >> "%s/ssh.log"\nexit 255\n' "$R" > "$R/bin/ssh"; chmod +x "$R/bin/ssh"
export GIT_SSH_COMMAND="$R/bin/ssh"
# A git that runs $HOOK just before the first command that has the word $HOOK_AT:
# this is how a test does something at exactly the wrong moment.
REAL_GIT=$(command -v git); export REAL_GIT
cat > "$R/bin/git" <<'SH'
#!/bin/bash
if [[ -n ${HOOK:-} && -f $HOOK && " $* " == *" $HOOK_AT "* ]]; then
  if [[ -z ${HOOK_ALWAYS:-} ]]; then mv "$HOOK" "$HOOK.ran"; run="$HOOK.ran"; else run=$HOOK; fi
  env -u HOOK -u GIT_INDEX_FILE bash "$run" >> "$R/hook.log" 2>&1
fi
exec "$REAL_GIT" "$@"
SH
chmod +x "$R/bin/git"
export PATH="$R/bin:$PATH"

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
say_log() { echo "--- $1" >&2; cat "$1" >&2; }

# on <machine> <command...>: run with that machine's home. G <machine> <workspace> <gojo args...>
on() {
  local m=$R/$1; shift
  HOME=$m/home GOJO_STATE_DIR=$m/state GOJO_SECRETS_FILE=$m/home/secrets.json CLAUDE_CONFIG_DIR=$m/home/.claude CODEX_HOME=$m/home/.codex \
    GOJO_WORKSPACE_HOME=$m/home/gojo GOJO_CONFIG_HOME=$m/home/.config/gojo GIT_CONFIG_GLOBAL=$m/home/.gitconfig "$@"
}
G() { local m=$1 ws=$2; shift 2; on "$m" node "$SOURCE/gojo.mjs" "$@" --workspace "$ws"; }
sync() { G "$1" "$2" sync --no-plugins --no-mcp --update-lock; }
for m in m1 m2 m3; do mkdir -p "$R/$m/home/gojo"; done

profile() { # <workspace> <repo> [environment name]
  local dir=$1/.gojo/profiles/${3:-acme}; mkdir -p "$dir"
  echo "{\"schemaVersion\":1,\"name\":\"${3:-acme}\",\"version\":\"1\",\"organization\":\"${ORG:-acme}\",\"artifacts\":{\"repo\":\"$2\",\"ref\":\"main\"},\"features\":{},\"sync\":{\"plugins\":false,\"mcp\":false}}" > "$dir/gojo.json"
  echo '{"servers":{}}' > "$dir/mcp-catalog.json"; echo '{"plugins":[]}' > "$dir/plugins.json"
}
# workspace <machine> <dir> <origin> <artifacts repo> [domain.artifacts json]
workspace() {
  local m=$1 ws=$2 origin=$3 name; name=$(basename "$2")
  profile "$ws" "$4"
  echo "{\"schemaVersion\":1,\"profile\":\"acme\",\"teamName\":\"$name\",\"repositories\":{\"root\":\"repos\",\"items\":[]}${5:+,\"artifacts\":$5}}" > "$ws/domain.json"
  "$REAL_GIT" init -q "$ws"
  [ -z "$origin" ] || "$REAL_GIT" -C "$ws" remote add origin "$origin"
  on "$m" node "$SOURCE/gojo.mjs" workspaces add "$name" "$ws" > "$R/add.log" 2>&1 || { say_log "$R/add.log"; fail "register $ws"; }
}
# edit <json file> <statement on d>
edit() { node -e 'const fs=require("fs"),f=process.argv[1],d=JSON.parse(fs.readFileSync(f,"utf8"));eval(process.argv[2]);fs.writeFileSync(f,JSON.stringify(d))' "$1" "$2"; }
json() { node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=eval("v"+process.argv[2]);console.log(typeof r==="string"?r:JSON.stringify(r))' "$1" "$2"; }
bare() { "$REAL_GIT" init -q --bare "$1"; "$REAL_GIT" -C "$1" config uploadpack.allowFilter "${2:-true}"; "$REAL_GIT" -C "$1" config uploadpack.allowAnySHA1InWant "${2:-true}"; }
at() { "$REAL_GIT" -C "$1" show "main:$2" 2>/dev/null; }          # a file in a bare repository
tip() { "$REAL_GIT" -C "$1" rev-parse -q --verify main 2>/dev/null; }
# teammate <bare> <message> <shell commands>: a commit pushed by plain Git, without gojo.
teammate() {
  local n=0 d; while [ -e "$R/mate.$n" ]; do n=$((n+1)); done; d=$R/mate.$n; mkdir "$d" || exit 1
  "$REAL_GIT" clone -q "$1" "$d/c" 2>/dev/null
  (cd "$d/c" && eval "$3" && "$REAL_GIT" add -A && "$REAL_GIT" commit -qm "$2" && "$REAL_GIT" push -q origin HEAD:main) || { echo "not ok - teammate: $2" >&2; exit 1; }
}
export -f teammate

H1=$R/m1/home/gojo/acme; H2=$R/m2/home/gojo/acme; H3=$R/m3/home/gojo
ART=$R/art.git; bare "$ART"; URL=file://$ART
SHOP_SSH=git@git.example.com:acme/shop-space.git; SHOP_HTTPS=https://someone@git.example.com/acme/shop-space; PLAT=git@git.example.com:acme/platform-space.git
C1=$H1/artifacts; C2=$H2/artifacts; A=$H1/shop/artifacts

# ── an empty repository, the link and what comes with it ────────────────────
workspace m1 "$H1/shop" "$SHOP_SSH" "$URL"
mkdir -p "$H1/shop/.claude" "$A"
S=$H1/shop/.claude/settings.local.json
echo '{"env":{"KEEP":"1"},"permissions":{"allow":["Bash(ls:*)"],"additionalDirectories":["/somewhere/else"]}}' > "$S"
sync m1 "$H1/shop" > "$R/s1.log" 2>&1 || { say_log "$R/s1.log"; fail 'first sync with an empty repository'; }
[ -L "$A" ] && [ "$(readlink "$A")" = ../artifacts/shop ] && [ -d "$C1/shop" ] && ok 'sync clones an empty repository and links artifacts/ (an empty folder) to ../artifacts/shop' || { say_log "$R/s1.log"; ls -la "$H1/shop"; fail 'link'; }
[ "$(git -C "$C1" symbolic-ref HEAD)" = refs/heads/main ] && [ "$(git -C "$C1" config core.sparseCheckoutCone)" = true ] && [ "$(git -C "$C1" sparse-checkout list)" = shop ] && ok 'the clone is on the declared branch and sparse, in cone mode' || fail 'sparse clone'
[ "$(json "$S" .permissions.additionalDirectories)" = "[\"/somewhere/else\",\"$C1/shop\"]" ] && [ "$(json "$S" .env.KEEP)" = 1 ] && [ "$(json "$S" .permissions.allow)" = '["Bash(ls:*)"]' ] && ok "the folder's real path is one of Claude's working folders; other settings are kept" || { cat "$S"; fail 'additionalDirectories'; }
sync m1 "$H1/shop" > "$R/s2.log" 2>&1 || { say_log "$R/s2.log"; fail 'second sync'; }
[ "$(json "$S" .permissions.additionalDirectories.length)" = 2 ] && ok 'a second sync adds nothing' || { cat "$S"; fail 'entry added twice'; }
[ "$(json "$C1/.git/gojo-workspaces.json" .folders.shop)" = "$H1/shop" ] && ok 'the clone knows which workspace a folder belongs to' || { cat "$C1/.git/gojo-workspaces.json"; fail 'owners file'; }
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
line m1 "$H1/shop" > "$R/line.log" 2>&1; grep -q '^artifacts: 1 new commit from teammates, not here yet (unpublished local changes' "$R/line.log" && ok 'the status line counts the commits that wait' || { say_log "$R/line.log"; fail 'status line'; }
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
echo more > "$A/more.html"
G m1 "$H1/shop" artifacts publish > "$R/p7.log" 2>&1 || { say_log "$R/p7.log"; fail 'publish with an ignored file in the way'; }
[ "$(cat "$A/notes.tmp")" = local-notes ] && [ "$(at "$ART" shop/notes.tmp)" = theirs ] && [ "$(at "$ART" shop/more.html)" = more ] && grep -q 'not all here yet' "$R/p7.log" && ok 'a publish leaves it too, and says that not everything could come in' || { say_log "$R/p7.log"; at "$ART" shop/notes.tmp; fail 'ignored file and publish'; }
G m1 "$H1/shop" artifacts publish > "$R/p8.log" 2>&1; grep -q 'nothing to publish' "$R/p8.log" && [ "$(at "$ART" shop/notes.tmp)" = theirs ] && ok "the next publish does not take the teammate's file for deleted" || { say_log "$R/p8.log"; fail 'phantom deletion'; }
rm "$A/notes.tmp"; G m1 "$H1/shop" artifacts publish > "$R/s5.log" 2>&1; [ "$(cat "$A/notes.tmp" 2>/dev/null)" = theirs ] && [ -z "$(git -C "$C1" status --porcelain)" ] && ok 'once it is out of the way, the next publish brings the rest' || { say_log "$R/s5.log"; git -C "$C1" status; fail 'recover'; }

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
refused() { # <label> <pattern>
  local t; t=$(tip "$ART")
  G m1 "$H1/shop" artifacts publish > "$R/x.log" 2>&1 && { say_log "$R/x.log"; fail "$1: published"; }
  [ "$(tip "$ART")" = "$t" ] && grep -Eq "$2" "$R/x.log" && ok "$1" || { say_log "$R/x.log"; fail "$1"; }
}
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
assert.notEqual(key('git@git.example.com:acme/shop.git'), key('git@git.example.org:acme/shop.git'));
for (const bad of [null, 7, '', '--upload-pack=x', 'ext::sh -c x', {}]) assert.equal(key(bad), null, String(bad));
assert.ok(!key('https://user:pw@git.example.com/acme/shop').includes('pw'));
assert.ok(!/[\x00-\x1f]/.test(plain('a\x1b[31m\nb')));
JS
on m1 node "$R/keys.mjs" "$SOURCE" && ok 'the addresses of one repository compare equal, whatever their form' || fail 'repository keys'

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
sync m1 "$OLD" > "$R/l4.log" 2>&1 || { say_log "$R/l4.log"; fail 'sync after a rename'; }
L=$(json "$OLD/.claude/settings.local.json" .permissions.additionalDirectories)
[ "$(cd "$OLD/artifacts" && pwd -P)" = "$C1/legacy-two" ] && [ -f "$C1/legacy/l.html" ] && [ "$L" = "[\"$C1/legacy-two\"]" ] && ok 'after artifacts.folder changes, sync moves the link and the working folder, and keeps the old files' || { say_log "$R/l4.log"; echo "$L"; fail 'rename'; }
rm "$C1/legacy/l.html"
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
sync m1 "$H1/shop" > /dev/null 2>&1   # domain.json changed above, and the lock follows it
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

[ ! -s "$R/ssh.log" ] && ok 'no workspace origin was contacted' || { cat "$R/ssh.log"; fail 'ssh was used'; }
echo "all $pass org-artifacts checks passed"
