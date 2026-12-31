#!/bin/bash
# The organization layout: gojo clone and gojo new put a workspace at
# <gojo home>/<organization>/<workspace>. Local file:// remotes, isolated
# HOME/config/state, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-layout.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-layout.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; H=$R/gojohome
mkdir -p "$B" "$R/home" "$R/cwd" "$R/remote" "$R/bin"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
# Record every call that writes the first files of a shared context folder.
grep -q '^export function scaffoldContext(' "$B/src/context-files.mjs" || { echo 'not ok - scaffoldContext moved'; exit 1; }
sed 's/^export function scaffoldContext(/function realScaffoldContext(/' src/context-files.mjs > "$B/src/context-files.mjs"
cat >> "$B/src/context-files.mjs" <<JS
import { appendFileSync } from 'node:fs';
export function scaffoldContext(ws, domain) { appendFileSync('$R/scaffolded', ws + ' ' + domain.context.source + '\\n'); return realScaffoldContext(ws, domain); }
JS
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$H"
GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); export GOJO_MCP_PORT
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_TRUST GOJO_MCP_GATEWAY
# A stub claude keeps the real one out; a git in front of the real one can hang in a clone (see "slow" below).
REAL_GIT=$(command -v git)
printf '#!/bin/sh\necho "[]"\n' > "$R/bin/claude"
cat > "$R/bin/git" <<SH
#!/bin/sh
echo "\$*" >> "$R/git.log"
case "\$*" in
  clone*slow.git*)
    for last in "\$@"; do :; done
    mkdir -p "\$last/.git"; echo partial > "\$last/.git/partial"; echo \$\$ > "$R/slow.pid"
    exec sleep 60 ;;
esac
exec "$REAL_GIT" "\$@"
SH
chmod +x "$R/bin/claude" "$R/bin/git"
export PATH="$R/bin:$PATH"
: > "$R/git.log"

G() { node "$B/gojo.mjs" "$@"; }
in_dir() { local dir=$1; shift; (cd "$dir" && G "$@"); }
FAST=(--no-setup --no-mcp --no-plugins --no-agents)
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
run() { # run LABEL LOG cmd...: must succeed
  local label=$1 log=$2; shift 2
  "$@" > "$R/$log" 2>&1 < /dev/null || { cat "$R/$log"; fail "$label"; }
}
refuse() { # refuse LABEL PATTERN cmd...: must fail and say PATTERN
  local label=$1 pattern=$2; shift 2
  "$@" > "$R/x.log" 2>&1 < /dev/null && { cat "$R/x.log"; fail "$label (unexpected success)"; }
  grep -Fq -- "$pattern" "$R/x.log" || { cat "$R/x.log"; fail "$label (missing '$pattern')"; }
}
registered() { node -e 'const fs=require("fs");const f=process.argv[1];const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{};const e=(s.workspaces||[]).find(w=>w.name===process.argv[2]);process.stdout.write(e?e.path:"")' "$GOJO_CONFIG_HOME/settings.json" "$1"; }
default_ws() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.workspace||"")' "$GOJO_CONFIG_HOME/settings.json"; }
scaffolded() { grep -Fqx "$1 context" "$R/scaffolded" 2> /dev/null; }
source_of() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1]+"/domain.json","utf8")).context?.source||"(none)")' "$1"; }
no_incoming() { [[ ! -e "$H/.incoming" ]] || { find "$H/.incoming" | head; fail "$1: .incoming was left behind"; }; }
reset() { r_ok && rm -rf "$H" "$R/state" "$R/config"; : > "$R/git.log"; }
tree() { (cd "$1" && find . -path ./.git -prune -o -print | LC_ALL=C sort; find "$1" -path "$1/.git" -prune -o -type f -exec cksum {} + | LC_ALL=C sort); }

# mkws NAME PROFILE_JSON [DOMAIN_EXTRA]: a team workspace repository with its environment inside, served as a bare remote.
mkws() {
  local dir=$R/src-$1
  mkdir -p "$dir/.gojo/profile"
  printf '%s\n' "$2" > "$dir/.gojo/profile/gojo.json"
  node -e '
    const [file, manifest, extra] = process.argv.slice(1);
    const name = JSON.parse(manifest).name;
    require("fs").writeFileSync(file, JSON.stringify({ schemaVersion: 1, profile: { name, source: "workspace", path: ".gojo/profile" },
      repositories: { root: "repos", items: [], submodules: false }, mcp: { enabled: false, servers: [] }, ...JSON.parse(extra || "{}") }, null, 2) + "\n");
  ' "$dir/domain.json" "$2" "${3:-}"
  git -C "$dir" init -qb main && git -C "$dir" add -A && git -C "$dir" commit -qm shared
  git clone -q --bare "$dir" "$R/remote/$1.git"
}
url() { echo "file://$R/remote/$1.git"; }
PLAIN='"features":{},"sync":{"plugins":false,"mcp":false}'
CHECK='"checks":[{"name":"probe","command":["touch","'$R'/ran"],"failing":"x"}]'
mkws shop '{"schemaVersion":1,"name":"team","organization":"acme",'"$PLAIN,$CHECK"'}'
mkws platform '{"schemaVersion":1,"name":"staging","organization":"acme",'"$PLAIN"'}'
mkws solo '{"schemaVersion":1,"name":"initech",'"$PLAIN"'}'
mkws other '{"schemaVersion":1,"name":"globex",'"$PLAIN"'}'
mkws badname '{"schemaVersion":1,"name":"artifacts",'"$PLAIN"'}'
mkws badorg '{"schemaVersion":1,"name":"team","organization":"../up",'"$PLAIN"'}'
mkws named '{"schemaVersion":1,"name":"team","organization":"acme",'"$PLAIN"'}' '{"teamName":"alpha"}'
git -C "$R/remote/named.git" branch beta main
git -C "$R/remote/other.git" branch shop main
git -C "$R/remote/other.git" branch artifacts main

# ── 1. a declared organization ──────────────────────────────────────────────
cd "$R/cwd"
run 'clone with a declared organization' c1.log G clone "$(url shop)" --trust "${FAST[@]}"
[[ -d "$H/acme/shop/.git" && $(registered shop) == "$H/acme/shop" && $(default_ws) == "$H/acme/shop" && ! -e "$H/shop" ]] \
  && ok 'a declared organization is the folder: <gojo home>/acme/shop, registered there' || { cat "$R/c1.log"; ls -R "$H" | head; fail 'declared organization'; }
grep -Fq "environment: team (workspace) at $H/acme/shop/.gojo/profile" "$R/c1.log" && ok 'the environment is read again at the final path' || { cat "$R/c1.log"; fail 'environment line'; }
no_incoming 'after a clone'
! grep -rFq '.incoming' "$H/acme/shop" "$R/state" "$R/config" && ok 'no file, trust record or setting names the first place of the clone' || { grep -rF '.incoming' "$H/acme/shop" "$R/state" "$R/config" | head -5; fail 'a trace of .incoming'; }
[[ $(ls -ld "$H/acme/shop" | cut -c1-10) == "$(mkdir "$R/plain-dir" && ls -ld "$R/plain-dir" | cut -c1-10)" ]] && ok 'the workspace folder has ordinary permissions' || { ls -ld "$H/acme/shop"; fail 'folder mode'; }
run 'a second environment of the organization' c1b.log G clone "$(url platform)" --trust "${FAST[@]}"
[[ -f "$H/acme/platform/domain.json" && ! -e "$H/staging" ]] && ok 'another environment of the same organization goes to the same folder' || fail 'second environment'
G workspaces list > "$R/list.log" 2>&1
grep -F "$H/acme/shop" "$R/list.log" | grep -Fq '(organization acme)' && ok 'workspaces list names the organization of a nested workspace' || { cat "$R/list.log"; fail 'workspaces list'; }

[[ ! -e "$R/scaffolded" ]] && ok 'a clone brings its own context: none is written into it' || { cat "$R/scaffolded"; fail 'clone scaffolded a context'; }

# What an older gojo stored when the path was typed in another letter case: the same rows, under that spelling.
IGNORES_CASE=; [[ -e "$R/CWD" ]] && IGNORES_CASE=1
respell() { # respell FROM TO: rename the workspace paths in the registry and in both trust files
  node -e '
    const fs = require("fs"); const [from, to, settings, ...stores] = process.argv.slice(1);
    const put = (file, doc) => fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
    const at = (dir) => (dir.startsWith(from) ? to + dir.slice(from.length) : dir);
    const s = JSON.parse(fs.readFileSync(settings, "utf8")); s.workspace = at(s.workspace);
    for (const row of s.workspaces) row.path = at(row.path);
    put(settings, s);
    for (const file of stores) {
      const doc = JSON.parse(fs.readFileSync(file, "utf8"));
      doc.workspaces = Object.fromEntries(Object.entries(doc.workspaces).map(([dir, row]) => [at(dir), row]));
      put(file, doc);
    }' "$1" "$2" "$R/config/settings.json" "$R/state/trust.json" "$R/state/trust-mode.json"
}
if [[ -n $IGNORES_CASE ]]; then
  mkdir "$R/keep" && cp "$R/config/settings.json" "$R/state/trust.json" "$R/state/trust-mode.json" "$R/keep/"
  respell "$H/acme/" "$H/ACME/"
  grep -Fq "$H/ACME/shop\": {" "$R/state/trust.json" && [[ $(registered shop) == "$H/ACME/shop" ]] || fail 'the older spelling was not set up'
  in_dir "$H/acme/shop" trust --show > "$R/old-case.log" 2>&1
  grep -Fq 'trust mode: source' "$R/old-case.log" && grep -Fq "$H/acme/shop" "$R/old-case.log" && ! grep -Eq 'no trust record|not trusted' "$R/old-case.log" && ok 'trust and its mode, stored by an older gojo in another letter case, still count' || { cat "$R/old-case.log"; fail 'old trust record'; }
  run 'sync a workspace stored in another letter case' old-case2.log in_dir "$H/acme/shop" sync --no-mcp --no-plugins --no-agents
  G workspaces list > "$R/old-case3.log" 2>&1
  [[ $(grep -c "$H/ACME/shop.*\[default\]" "$R/old-case3.log") == 1 && $(grep -c '^  \* ' "$R/old-case3.log") == 1 ]] && grep -Fq 'effective: shop (default)' "$R/old-case3.log" && ok 'and so does its registry row, with its name and as the default' || { cat "$R/old-case3.log"; fail 'old registry row'; }
  run 'register it again' old-case4.log G workspaces add shop "$H/acme/shop"
  [[ $(registered shop) == "$H/acme/shop" && $(default_ws) == "$H/acme/shop" && $(grep -c '"path"' "$R/config/settings.json") == 2 ]] && ok 'registering it again corrects the row instead of adding one' || { cat "$R/config/settings.json"; fail 'row not corrected'; }
  in_dir "$H/acme/shop" trust --revoke > "$R/old-case5.log" 2>&1
  ! grep -Fiq "$H/acme/shop\": {" "$R/state/trust.json" && ok 'revoking trust removes the record in either spelling' || { cat "$R/old-case5.log" "$R/state/trust.json"; fail 'a revoked record stayed'; }
  cp "$R/keep/settings.json" "$R/config/"; cp "$R/keep/trust.json" "$R/keep/trust-mode.json" "$R/state/"
fi

# ── 2. fallback to the profile's name ───────────────────────────────────────
run 'clone without an organization' c2.log G clone "$(url solo)" --trust "${FAST[@]}"
[[ $(registered solo) == "$H/initech/solo" && -f "$H/initech/solo/domain.json" ]] && ok 'without an organization the profile name is the folder' || { cat "$R/c2.log"; fail 'fallback'; }
refuse 'a profile name that is no folder name' "set \"organization\" in the profile's gojo.json" G clone "$(url badname)" --trust "${FAST[@]}"
no_incoming 'a bad profile name'; ok "a profile name that cannot be a folder is refused and points at \"organization\""
refuse 'an organization that is a path' 'organization must be one folder name' G clone "$(url badorg)" --trust "${FAST[@]}"
no_incoming 'a bad organization'
! grep -Fq '.incoming' "$R/x.log" && [[ ! -e "$R/up" && -z $(registered badorg) ]] && ok 'an organization that would leave the gojo home is refused; the message names the file in the repository' || { cat "$R/x.log"; fail 'bad organization'; }

# ── 3. trust: asked once, for the final path; nothing runs before it ────────
if command -v expect > /dev/null 2>&1; then
  reset
  expect -c "set timeout 60; log_file -noappend $R/ask.log; spawn node $B/gojo.mjs clone $(url shop) --name asked --no-setup --no-mcp --no-plugins --no-agents; expect \"Team name\" {send \"main\\r\"} timeout {exit 9}; expect \"Continue?\" {send \"y\\r\"} timeout {exit 8}; expect eof; catch wait result; exit [lindex \$result 3]" > /dev/null 2>&1 || { cat "$R/ask.log"; fail 'clone on a terminal'; }
  [[ $(grep -c 'Continue?' "$R/ask.log") == 1 ]] && ok 'on a terminal trust is asked once' || { cat "$R/ask.log"; fail 'trust asked more than once'; }
  G trust --show --workspace "$H/acme/asked" > "$R/show.log" 2>&1
  run 'sync after the accepted clone' ask-sync.log G sync --workspace "$H/acme/asked" --no-mcp --no-plugins --no-agents
  grep -Fq 'trust mode: source' "$R/show.log" && ok 'and recorded for the final path: a later sync asks nothing' || { cat "$R/show.log"; fail 'trust record'; }
else
  ok 'trust prompt (expect not installed)'
fi

# ── 4. a Git-sourced profile, one folder of its repository ──────────────────
reset
mkdir -p "$R/profiles-src/acme-team"
printf '%s\n' '{"schemaVersion":1,"name":"acme-team","organization":"acme",'"$PLAIN,$CHECK"',"tools":[{"name":"t","check":["touch","'"$R"'/ran"],"install":["touch","'"$R"'/ran"]}]}' > "$R/profiles-src/acme-team/gojo.json"
git -C "$R/profiles-src" init -qb main && git -C "$R/profiles-src" add -A && git -C "$R/profiles-src" commit -qm profiles
git clone -q --bare "$R/profiles-src" "$R/remote/profiles.git"
mkws gitted '{"schemaVersion":1,"name":"unused",'"$PLAIN"'}' '{"profile":{"name":"acme-team","source":"'"$(url profiles)"'","ref":"main","path":"acme-team"}}'
refuse 'a Git profile without trust' 'is not trusted' G clone "$(url gitted)" "${FAST[@]}"
[[ ! -e "$R/ran" ]] && ok 'reading a Git-sourced profile runs nothing the profile declares' || fail 'something ran before trust'
[[ -f "$H/acme/gitted/domain.json" ]] && grep -Fq "$H/acme/gitted" "$R/x.log" && ! grep -Fq '.incoming' "$R/x.log" && ok 'the trust question is about the final path, <gojo home>/acme/gitted' || { cat "$R/x.log"; fail 'trust path'; }
no_incoming 'an untrusted clone'
reset
run 'clone with a Git profile' c4.log G clone "$(url gitted)" --trust "${FAST[@]}"
[[ $(registered gitted) == "$H/acme/gitted" ]] && ok 'the organization of a Git-sourced profile decides the folder' || fail 'git profile'
reset
r_ok && mv "$R/remote/profiles.git" "$R/remote/profiles.gone"
refuse 'an unreachable profile' 'could not clone profile acme-team' G clone "$(url gitted)" --trust "${FAST[@]}"
mv "$R/remote/profiles.gone" "$R/remote/profiles.git"
no_incoming 'an unreachable profile'; [[ -z $(ls -A "$H") ]] && ok 'a profile that cannot be fetched stops the clone and leaves nothing' || fail 'leftovers after a profile failure'

# ── 5. an explicit destination ──────────────────────────────────────────────
reset
run 'clone to a directory' c5.log G clone "$(url shop)" "$R/cwd/here" --trust "${FAST[@]}"
[[ -f "$R/cwd/here/domain.json" && $(registered here) == "$R/cwd/here" && ! -e "$H/acme" ]] && ok 'an explicit directory overrides the layout' || fail 'explicit destination'
run '--name with a directory' c5b.log G clone "$(url solo)" "$R/cwd/folder" --name nice --default --trust "${FAST[@]}"
[[ $(registered nice) == "$R/cwd/folder" && -z $(registered folder) && $(default_ws) == "$R/cwd/folder" ]] && ok '--name with a directory names the workspace, not the folder' || { cat "$R/config/settings.json"; fail '--name with a directory'; }
(cd "$R/cwd/folder" && G init --trust --no-mcp --no-plugins --no-agents) > "$R/reinit.log" 2>&1 < /dev/null || { cat "$R/reinit.log"; fail 'init again'; }
[[ $(registered nice) == "$R/cwd/folder" && -z $(registered folder) ]] && ok 'and gojo init there keeps that name' || { cat "$R/config/settings.json"; fail 'init renamed the workspace'; }

# ── 6. the same workspace name in two organizations ─────────────────────────
reset
run 'the first shop' c6.log G clone "$(url shop)" --trust "${FAST[@]}"
: > "$R/git.log"
refuse 'the same name in another organization' "a workspace named 'shop' is already registered at $H/acme/shop" G clone "$(url other)" --team shop --trust "${FAST[@]}"
grep -Fq -- '--name' "$R/x.log" && ! grep -q '^clone' "$R/git.log" && ok 'the second workspace of a name is refused before anything is fetched, and --name is suggested' || { cat "$R/x.log" "$R/git.log"; fail 'name collision'; }
run 'the second shop with --name' c6b.log G clone "$(url other)" --team shop --name shop-two --trust "${FAST[@]}"
[[ $(registered shop-two) == "$H/globex/shop-two" && $(registered shop) == "$H/acme/shop" ]] && [[ $(git -C "$H/globex/shop-two" branch -r) == *origin/shop* ]] \
  && ok '--name names folder and registry entry; the team still picks the branch' || { cat "$R/c6b.log"; fail '--name'; }

# ── 7. an old workspace with the organization's name is in the way ──────────
mkold() { # mkold DIR: a workspace as 0.41.0 left it, directly in the gojo home
  mkdir -p "$1/docs" "$1/.gojo/profile" "$1/.gojo/context/tasks"
  printf '%s\n' '{"schemaVersion":1,"name":"team",'"$PLAIN"'}' > "$1/.gojo/profile/gojo.json"
  printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"context":{"source":"docs"},"mcp":{"enabled":false,"servers":[]}}' > "$1/domain.json"
  echo '# notes' > "$1/docs/notes.md"
  git -C "$1" init -qb main && git -C "$1" add -A && git -C "$1" commit -qm old
}
for how in unregistered registered; do
  reset; mkold "$H/acme"
  if [[ $how == registered ]]; then run 'register the old workspace' reg.log G workspaces add acme "$H/acme"; fi
  before=$(tree "$H/acme")
  refuse "an old workspace in the way ($how)" "$H/acme is a workspace itself" G clone "$(url shop)" --trust "${FAST[@]}"
  [[ $(tree "$H/acme") == "$before" ]] || fail "the old workspace changed ($how)"
  no_incoming "an old workspace in the way ($how)"
done
ok 'an old workspace at <gojo home>/<organization> is refused, untouched, and nothing is nested in it'
printf '%s\n' '{"schemaVersion":1,"name":"acme",'"$PLAIN"'}' > "$R/acme.json"; mkdir -p "$R/envs/acme"; cp "$R/acme.json" "$R/envs/acme/gojo.json"
refuse 'gojo new with an old workspace in the way' "$H/acme is a workspace itself" G new fresh --env-from "$R/envs/acme" --yes "${FAST[@]:1}"
[[ ! -e "$H/acme/fresh" ]] && ok 'gojo new refuses the same' || fail 'new nested a workspace'
reset; mkold "$H"
refuse 'the gojo home is a workspace' "inside the workspace $H" G clone "$(url shop)" --trust "${FAST[@]}"
! grep -q '^clone.*shop.git' "$R/git.log" && ok 'a gojo home that is a workspace itself is refused before anything is fetched' || fail 'legacy gojo home'

# ── 8. reserved names ───────────────────────────────────────────────────────
reset
for name in artifacts Artifacts .hidden a/b; do refuse "--name $name" "--name '$name'" G clone "$(url shop)" --name "$name" --trust "${FAST[@]}"; done
refuse '--team artifacts' "the workspace name 'artifacts' is a name gojo reserves" G clone "$(url other)" --team artifacts --trust "${FAST[@]}"
refuse 'gojo new artifacts' "the workspace name 'artifacts' is a name gojo reserves" G new artifacts --yes "${FAST[@]:1}"
[[ ! -e "$H" ]] && ok 'artifacts and names starting with a dot cannot name a workspace' || { ls -A "$H"; fail 'reserved names left something'; }
run 'an organization folder' c8.log G clone "$(url shop)" --trust "${FAST[@]}"
refuse 'a directory in the place of the artifacts clone' "uses 'artifacts', a name gojo reserves" G clone "$(url other)" "$H/acme/artifacts" --name x --trust "${FAST[@]}"
refuse 'a directory with a dot' "uses '.x', a name gojo reserves" G new x --path "$H/acme/.x" --yes "${FAST[@]:1}"
refuse 'a directory in .incoming' 'where gojo clone keeps unfinished clones' G clone "$(url other)" "$H/.incoming/x" --trust "${FAST[@]}"
[[ ! -e "$H/acme/artifacts" && ! -e "$H/acme/.x" && ! -e "$H/.incoming" ]] && ok 'nor can an explicit directory take a reserved place' || fail 'reserved place used'

# ── 9. an organization folder is not a workspace ────────────────────────────
INIT=(init --trust --no-mcp --no-plugins --no-agents)
refuse 'init in an organization folder' "is the folder of the organization 'acme'" in_dir "$H/acme" "${INIT[@]}"
[[ ! -e "$H/acme/domain.json" && ! -e "$H/acme/.gojo" ]] && ok 'gojo init refuses to run in an organization folder' || fail 'init wrote into the organization folder'
mkdir -p "$H/globex/artifacts/.git" "$H/globex/artifacts/shop" "$H/.incoming/x"
echo '{"schemaVersion":1,"folders":{}}' > "$H/globex/artifacts/.git/gojo-workspaces.json"
refuse 'clone to an organization folder' "is the folder of the organization 'acme'" G clone "$(url other)" "$H/acme" --name y --trust "${FAST[@]}"
refuse 'init beside an artifacts clone' "is the folder of the organization 'globex'" in_dir "$H/globex" "${INIT[@]}"
refuse 'init in an artifacts clone' "uses 'artifacts', a name gojo reserves" in_dir "$H/globex/artifacts/shop" "${INIT[@]}"
refuse 'init in .incoming' 'where gojo clone keeps unfinished clones' in_dir "$H/.incoming/x" "${INIT[@]}"
[[ ! -e "$H/globex/domain.json" && ! -e "$H/globex/artifacts/shop/domain.json" && ! -e "$H/.incoming/x/domain.json" ]] && ok 'nor beside or in an artifacts clone, nor in .incoming' || fail 'init wrote into a reserved place'
rmdir "$H/.incoming/x" "$H/.incoming"
mkdir -p "$H/project/tool" && git -C "$H/project/tool" init -q
run 'init in an ordinary folder of the gojo home' init-plain.log in_dir "$H/project" "${INIT[@]}"
[[ $(registered project) == "$H/project" ]] && ok 'an ordinary folder in the gojo home can still become a workspace' || fail 'ordinary folder'
(cd "$H/acme" && G status --json) > "$R/status.json" 2> "$R/status.err"
node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const at=JSON.stringify(s);process.exit(at.includes(process.argv[2]+"/shop")?0:1)' "$R/status.json" "$H/acme" \
  && ok 'a command run in the organization folder uses the default workspace, not the folder' || { cat "$R/status.json" "$R/status.err"; fail 'resolution in the organization folder'; }
cat > "$R/fallback.mjs" <<JS
const { defaultWorkspaceDir } = await import('$B/src/core/home.mjs');
console.log(defaultWorkspaceDir());
JS
reset; [[ $(node "$R/fallback.mjs") == "$H/gojo" ]] || fail 'the fallback without an organization changed'
mkold "$H/gojo/shop"
[[ $(node "$R/fallback.mjs") == "$H/gojo/gojo" ]] && ok 'an organization that is itself named gojo is not taken for the default workspace' || { node "$R/fallback.mjs"; fail 'fallback'; }

# ── 10. a failure leaves nothing behind ─────────────────────────────────────
reset; mkdir -p "$H/.incoming/somebody-else"; echo keep > "$H/.incoming/somebody-else/file"
refuse 'a repository that does not exist' 'workspace clone failed' G clone "$(url missing)" --trust "${FAST[@]}"
mkdir "$R/src-code" && git -C "$R/src-code" init -qb main && echo x > "$R/src-code/x" && git -C "$R/src-code" add -A && git -C "$R/src-code" commit -qm x && git clone -q --bare "$R/src-code" "$R/remote/code.git"
refuse 'a repository that is no workspace' 'the repository has no domain.json' G clone "$(url code)" --trust "${FAST[@]}"
refuse 'a team that contradicts the workspace' "teamName is already 'alpha'" G clone "$(url named)" --team beta --trust "${FAST[@]}"
node "$B/gojo.mjs" clone "$(url slow)" --trust "${FAST[@]}" > "$R/slow.log" 2>&1 < /dev/null & clone_pid=$!
for _ in $(seq 100); do [[ -s "$R/slow.pid" ]] && break; sleep 0.1; done
[[ -s "$R/slow.pid" && $(ls "$H/.incoming" | wc -l) -eq 2 ]] || { cat "$R/slow.log"; kill "$clone_pid" 2> /dev/null; fail 'the slow clone did not start'; }
kill -TERM "$clone_pid"; wait "$clone_pid"; rc=$?
[[ $rc == 143 ]] && ! kill -0 "$(cat "$R/slow.pid")" 2> /dev/null && ok 'an interrupted clone stops its git and exits as interrupted' || { cat "$R/slow.log"; fail "interrupted clone: exit $rc"; }
[[ $(ls -A "$H") == .incoming && $(ls -A "$H/.incoming") == somebody-else && $(cat "$H/.incoming/somebody-else/file") == keep ]] \
  && ok 'every failed or interrupted clone removes its own folder and no other' || { find "$H"; fail 'leftovers'; }
[[ ! -e "$R/config/settings.json" ]] || ! grep -q '"name"' "$R/config/settings.json" && ok 'and registers nothing' || fail 'a failed clone was registered'

# ── 11. clones at the same time ─────────────────────────────────────────────
reset
pids=()
for name in shop platform solo; do G clone "$(url "$name")" --trust "${FAST[@]}" > "$R/par-$name.log" 2>&1 < /dev/null & pids+=($!); done
for pid in "${pids[@]}"; do wait "$pid" || { cat "$R"/par-*.log; fail 'a clone running beside others failed'; }; done
[[ -f "$H/acme/shop/domain.json" && -f "$H/acme/platform/domain.json" && -f "$H/initech/solo/domain.json" ]] && ok 'three clones at the same time all arrive' || fail 'parallel clones'
reset
G clone "$(url shop)" --trust "${FAST[@]}" > "$R/same-1.log" 2>&1 < /dev/null & one=$!
G clone "$(url shop)" --trust "${FAST[@]}" > "$R/same-2.log" 2>&1 < /dev/null & two=$!
wait "$one"; a=$?; wait "$two"; b=$?
[[ $((a == 0)) -ne $((b == 0)) ]] && git -C "$H/acme/shop" status > /dev/null && ok 'of two clones of one workspace exactly one wins, and the other is refused' || { cat "$R"/same-*.log; fail "same clone twice: $a $b"; }
no_incoming 'parallel clones'

# ── 12. a workspace from before 0.42.0 ──────────────────────────────────────
reset; mkold "$H/legacy"
run 'register the old workspace' old.log G workspaces add legacy "$H/legacy"
run 'sync the old workspace' old-sync.log G sync --workspace "$H/legacy" --trust --no-mcp --no-plugins --no-agents
before=$(tree "$H/legacy")
run 'a new clone beside it' old-beside.log G clone "$(url shop)" --trust "${FAST[@]}"
run 'sync it again' old-again.log G sync --workspace "$H/legacy" --no-mcp --no-plugins --no-agents
run 'init it again' old-init.log in_dir "$H/legacy" init --no-mcp --no-plugins --no-agents
[[ $(tree "$H/legacy") == "$before" && $(registered legacy) == "$H/legacy" && $(source_of "$H/legacy") == docs && ! -e "$H/legacy/context" ]] \
  && ok 'a 0.41.0 workspace stays where it is, on docs, unchanged by a clone beside it, sync and init' || { diff <(echo "$before") <(tree "$H/legacy"); fail 'old workspace changed'; }

# ── 13. cloning again after deleting the old folder ─────────────────────────
reset; mkold "$H/shop"
run 'register the old shop' stale.log G workspaces add shop "$H/shop"; run 'make it the default' stale2.log G workspaces use shop
r_ok && rm -rf "$H/shop"
run 'clone again to adopt the layout' stale3.log G clone "$(url shop)" --trust "${FAST[@]}"
[[ $(registered shop) == "$H/acme/shop" && $(default_ws) == "$H/acme/shop" && $(grep -c '"path"' "$R/config/settings.json") == 1 ]] && grep -Fq "its folder $H/shop is gone" "$R/stale3.log" \
  && ok 'a workspace whose old folder was deleted can be cloned again: the new place takes over its name and the default' || { cat "$R/stale3.log" "$R/config/settings.json"; fail 'stale registry row'; }

# ── 14. gojo new ────────────────────────────────────────────────────────────
reset; NEW=(--yes --no-plugins --no-mcp --no-agents)
run 'new with the bundled environment' n1.log G new demo "${NEW[@]}"
[[ $(registered demo) == "$H/base/demo" && $(source_of "$H/base/demo") == context ]] && scaffolded "$H/base/demo" && [[ -d "$H/base/demo/context" && ! -e "$H/base/demo/docs" ]] && ok 'gojo new uses the profile name as the folder, and context/ for shared context' || { cat "$R/n1.log"; fail 'new'; }
mkdir -p "$R/envs/dev" "$R/envs/odd"
printf '%s\n' '{"schemaVersion":1,"name":"dev","organization":"acme",'"$PLAIN"'}' > "$R/envs/dev/gojo.json"
printf '%s\n' '{"schemaVersion":1,"name":"artifacts",'"$PLAIN"'}' > "$R/envs/odd/gojo.json"
run 'new with a declared organization' n2.log G new tools --team crew --env-from "$R/envs/dev" "${NEW[@]}"
[[ $(registered tools) == "$H/acme/tools" ]] && ok 'gojo new uses the organization its environment declares' || { cat "$R/n2.log"; fail 'new with an organization'; }
refuse 'new with an unusable profile name' "set \"organization\" in the profile's gojo.json" G new odd --env-from "$R/envs/odd" "${NEW[@]}"
refuse 'new with an unknown environment' "environment 'nosuch' is not available" G new odd --profile nosuch "${NEW[@]}"
refuse 'new with a taken name' "a workspace named 'demo' is already registered" G new demo --env-from "$R/envs/dev" "${NEW[@]}"
[[ ! -e "$H/acme/odd" && ! -e "$H/base/odd" && ! -e "$H/acme/demo" ]] && ok 'gojo new refuses an unusable or unknown environment and a taken name before it writes' || fail 'new wrote before refusing'
run 'new --path' n3.log G new away --path "$R/cwd/away" "${NEW[@]}"
[[ $(registered away) == "$R/cwd/away" ]] && ok 'gojo new --path overrides the layout' || fail 'new --path'

# ── 15. an unfinished gojo new, in the new place and in the old one ─────────
ART="file://$R/remote/later-artifacts.git"
refuse 'an interrupted new' 'resume with: ' G new later --team crew --user alice --env-from "$R/envs/dev" --artifacts "$ART" "${NEW[@]}"
[[ -f "$H/acme/later/.gojo/incomplete-setup.json" ]] && grep -Fq "gojo new later --resume --path $H/acme/later" "$R/x.log" || { cat "$R/x.log"; fail 'no resumable workspace in the organization folder'; }
refuse 'the same new again' "gojo new later --resume --path $H/acme/later" G new later --team crew "${NEW[@]}"
git init -q --bare "$R/remote/later-artifacts.git"; mkdir "$R/src-art" && git -C "$R/src-art" init -qb main && echo a > "$R/src-art/a.md" && git -C "$R/src-art" add -A && git -C "$R/src-art" commit -qm a && git -C "$R/src-art" push -q "$R/remote/later-artifacts.git" main && git -C "$R/remote/later-artifacts.git" symbolic-ref HEAD refs/heads/main
run 'resume without --path' n4.log G new later --resume
[[ ! -e "$H/acme/later/.gojo/incomplete-setup.json" && -f "$H/acme/later/domain.lock.json" && $(registered later) == "$H/acme/later" ]] && ok 'gojo new <name> --resume finds the unfinished workspace in its organization folder' || { cat "$R/n4.log"; fail 'resume'; }
# As 0.41.0 left it: directly in the gojo home, docs, the same marker format.
mkdir -p "$H/older/.gojo"
printf '%s\n' '{"schemaVersion":1,"profile":"base","teamName":"crew","repositories":{"root":"repos","items":[],"submodules":true},"wiki":{"path":"wiki"},"artifacts":{"path":"artifacts"},"context":{"source":"docs"},"skills":[],"mcp":{"enabled":false,"servers":[]}}' > "$H/older/domain.json"
printf '%s\n' '{"schemaVersion":1,"marker":"gojo-new-incomplete","name":"older","createdAt":"2025-12-25T00:00:00.000Z","engineVersion":"0.41.0","options":{"team":"crew","user":"alice","profile":"base","envFrom":null,"wiki":null,"artifacts":null,"makeDefault":false,"noPlugins":true,"noMcp":true,"noAgents":true}}' > "$H/older/.gojo/incomplete-setup.json"
refuse 'new over an older unfinished one' "gojo new older --resume --path $H/older" G new older --team crew "${NEW[@]}"
run 'resume a workspace an older gojo started' n5.log G new older --resume
[[ $(registered older) == "$H/older" && ! -e "$H/older/.gojo/incomplete-setup.json" && $(source_of "$H/older") == docs && ! -e "$H/older/context" && ! -e "$H/base/older" ]] && ! grep -Fq "$H/older" "$R/scaffolded" \
  && ok 'one that an older gojo started at <gojo home>/<name> resumes there and keeps docs' || { cat "$R/n5.log"; fail 'resume an old one'; }

# ── 16. the context folder of gojo init ─────────────────────────────────────
mkdir -p "$R/cwd/with-docs/docs" "$R/cwd/without-docs"; echo mine > "$R/cwd/with-docs/docs/a.md"
run 'init with docs/' i1.log in_dir "$R/cwd/with-docs" "${INIT[@]}"
run 'init without docs/' i2.log in_dir "$R/cwd/without-docs" "${INIT[@]}"
[[ $(source_of "$R/cwd/with-docs") == docs && ! -e "$R/cwd/with-docs/context" && $(ls "$R/cwd/with-docs/docs") == a.md && $(source_of "$R/cwd/without-docs") == context ]] \
  && scaffolded "$R/cwd/without-docs" && ! grep -Fq "$R/cwd/with-docs" "$R/scaffolded" \
  && ok 'gojo init keeps an existing docs/ as the context folder, else it uses context/' || fail 'init context folder'

# ── 17. submodules are fetched in the final place ───────────────────────────
reset
git clone -q --bare "$R/src-code" "$R/remote/api.git"
mkdir -p "$R/src-sub/.gojo/profile" && cp "$R/src-platform/.gojo/profile/gojo.json" "$R/src-sub/.gojo/profile/"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"staging","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[{"path":"repos/shop/api","repo":"'"$(url api)"'","ref":"main"}],"submodules":true},"mcp":{"enabled":false,"servers":[]}}' > "$R/src-sub/domain.json"
git -C "$R/src-sub" init -qb main && git -C "$R/src-sub" submodule --quiet add -b main "$(url api)" repos/shop/api && git -C "$R/src-sub" add -A && git -C "$R/src-sub" commit -qm sub
git clone -q --bare "$R/src-sub" "$R/remote/sub.git"
run 'a workspace with submodules' sub.log G clone "$(url sub)" --trust "${FAST[@]}"
[[ $(git -C "$H/acme/sub/repos/shop/api" rev-parse --show-toplevel) == "$H/acme/sub/repos/shop/api" ]] && ! grep -rFq '.incoming' "$H/acme/sub/.git" && ok 'submodules are initialised after the move and know only the final path' || { cat "$R/sub.log"; fail 'submodules'; }

# ── 18. what needs a registered workspace ───────────────────────────────────
node --input-type=module - "$SOURCE" <<'JS' && ok 'gojo docs list, view and a finish plan only read; starting or applying a docs session does not' || fail 'docs classification'
import assert from 'node:assert/strict';
const { isMutatingCommand } = await import(`${process.argv[2]}/src/host/announce.mjs`);
const docs = (positionals, flags = {}) => isMutatingCommand('docs', { positionals, ...flags });
for (const sub of ['list', 'view', 'finish']) assert.equal(docs([sub]), false, sub);
assert.equal(docs(['finish', 'shop/api'], { apply: true }), true);
assert.equal(docs(['finish', 'shop/api'], { cleanup: true }), true);
assert.equal(docs(['shop/api']), true);
JS

# The environments below run nothing, so none of these clones has anything to accept.
# ── 19. an organization or workspace folder in another letter case ─────────
mkws tools '{"schemaVersion":1,"name":"team","organization":"ACME",'"$PLAIN"'}' '{"repositories":{"root":"repos","items":[{"path":"repos/shop/api","repo":"'"$(url api)"'","ref":"main"}],"submodules":false}}'
reset
run 'the first workspace of acme' case1.log G clone "$(url platform)" "${FAST[@]}"
run 'a workspace of ACME' case2.log G clone "$(url tools)" "${FAST[@]}"
if [[ -n $IGNORES_CASE ]]; then
  [[ $(registered tools) == "$H/acme/tools" && $(ls "$H") == acme ]] && ok 'an organization in another letter case gets the folder that is there, and its spelling' || { cat "$R/config/settings.json"; fail 'organization in another case'; }
  ! grep -rFq "$H/ACME" "$R/state" "$R/config" "$H/acme/tools" && ok 'no trust record, setting or lock has the other spelling' || { grep -rF "$H/ACME" "$R/state" "$R/config" "$H/acme/tools" | head -5; fail 'the other spelling was stored'; }
  grep -Fq 'trust mode: source' "$R/case2.log" && ok 'and it follows its branch like any other clone' || { cat "$R/case2.log"; fail 'trust mode in another case'; }
  in_dir "$H/acme/tools/repos/shop/api" worktree whoami --json > "$R/case-who.json" 2> "$R/case-who.err" || { cat "$R/case-who.err"; fail 'whoami in another case'; }
  grep -Fq 'shop/api' "$R/case-who.json" && ok 'its main clones know where they are' || { cat "$R/case-who.json"; fail 'whoami in another case'; }
  run 'start a task there' case-start.log in_dir "$H/acme/tools" start T-1 --repos shop/api
  in_dir "$H/acme/tools" finish T-1 --json > "$R/case-finish.json" 2> "$R/case-finish.err"
  grep -Fq '"repositories"' "$R/case-finish.json" && ! grep -Fq 'recorded worktree' "$R/case-finish.json" && ok 'and gojo finish finds the worktree gojo start made' || { cat "$R/case-finish.json" "$R/case-finish.err"; fail 'finish in another case'; }

  # The same workspace, however it is named: the option, the environment, and a registry row from an older gojo.
  finds() { # finds LABEL TASK cmd...: start a task and a docs session through cmd, then finish must know both worktrees
    local label=$1 task=$2; shift 2
    run "$label: start" finds.log "$@" start "$task" --repos shop/api
    "$@" finish "$task" --json > "$R/finds.json" 2> "$R/finds.err"
    grep -Fq '"repositories"' "$R/finds.json" && ! grep -Fq 'recorded worktree' "$R/finds.json" || { cat "$R/finds.json" "$R/finds.err"; fail "$label: finish"; }
    run "$label: docs" finds.log "$@" docs shop/api --name "docs-$task" --no-open
    run "$label: docs finish" finds.log "$@" docs finish "docs-$task"
    ! grep -Fq "$H/ACME" "$R/finds.log" && ! grep -rFq "$H/ACME" "$H/acme/tools/.gojo/state" && ok "$label" || { cat "$R/finds.log"; fail "$label: the typed spelling was kept"; }
  }
  with_option() { G "$@" --workspace "$H/ACME/Tools"; }
  with_env() { GOJO_WORKSPACE="$H/ACME/Tools" G "$@"; }
  finds '--workspace in another letter case names the same workspace, for tasks and docs' T-2 with_option
  finds 'and so does GOJO_WORKSPACE' T-3 with_env
  cp "$R/config/settings.json" "$R/keep/"
  node -e 'const fs=require("fs");const [f,a,b]=process.argv.slice(1);fs.writeFileSync(f,fs.readFileSync(f,"utf8").split(a).join(b))' "$R/config/settings.json" "$H/acme/tools" "$H/ACME/tools"
  [[ $(registered tools) == "$H/ACME/tools" ]] || fail 'the older row was not set up'
  finds 'and the current folder, when an older gojo registered it in another letter case' T-4 in_dir "$H/acme/tools"
  # A worktree that an older gojo made there: Git and the ownership marker have the typed path.
  node -e '
    const fs = require("fs"), path = require("path"), crypto = require("crypto"); const [git, from, to] = process.argv.slice(1);
    const markers = path.join(git, "gojo-worktrees"); let made = 0;
    for (const name of fs.readdirSync(markers)) {
      const marker = JSON.parse(fs.readFileSync(path.join(markers, name), "utf8"));
      if (path.basename(marker.path) !== "T-4") continue;
      marker.path = marker.path.replace(from, to); fs.rmSync(path.join(markers, name)); made += 1;
      const digest = crypto.createHash("sha256").update(marker.path).digest("hex").slice(0, 24);
      fs.writeFileSync(path.join(markers, digest + ".json"), JSON.stringify(marker));
    }
    const link = path.join(git, "worktrees", "T-4", "gitdir"); fs.writeFileSync(link, fs.readFileSync(link, "utf8").replace(from, to));
    process.exit(made === 1 ? 0 : 1);
  ' "$H/acme/tools/repos/shop/api/.git" "$H/acme/tools" "$H/ACME/tools" || fail 'the older worktree was not set up'
  git -C "$H/acme/tools/repos/shop/api" worktree list | grep -Fq "$H/ACME/tools/" || fail 'Git does not have the typed path'
  in_dir "$H/acme/tools" finish T-4 --json > "$R/finds.json" 2>&1
  ! grep -Fq 'recorded worktree' "$R/finds.json" || { cat "$R/finds.json"; fail 'finish of an older worktree'; }
  run 'remove an older worktree' old-wt.log in_dir "$H/acme/tools" worktree remove shop api T-4
  [[ ! -e "$H/acme/tools/.worktrees/shop/api/T-4" ]] && ok 'a worktree that an older gojo recorded as typed can be finished and removed' || { cat "$R/old-wt.log"; fail 'older worktree'; }
  cp "$R/keep/settings.json" "$R/config/"

  mkdir -p "$H/acme/Hand" "$H/acme/Fresh" "$R/cwd/Typed"
  run 'a hand-made workspace folder' case3.log G clone "$(url platform)" --name hand "${FAST[@]}"
  [[ $(registered hand) == "$H/acme/Hand" && $(ls "$H/acme" | grep -i hand) == Hand && -z $(registered Hand) ]] && ok 'an empty folder made by hand keeps its spelling, and the workspace the name you gave' || { cat "$R/config/settings.json"; fail 'hand-made folder'; }
  run 'gojo new in a hand-made folder' case4.log G new fresh --env-from "$R/envs/acme" "${NEW[@]}"
  [[ $(registered fresh) == "$H/acme/Fresh" ]] && ok 'gojo new does the same' || { cat "$R/config/settings.json"; fail 'gojo new in another case'; }
  run 'a typed directory' case5.log G clone "$(url solo)" "$R/CWD/typed" --name typed "${FAST[@]}"
  [[ $(registered typed) == "$R/cwd/Typed" ]] && ok 'and so does a directory typed in another letter case' || { cat "$R/config/settings.json"; fail 'typed directory'; }
  refuse 'a reserved place in another case' "uses 'artifacts', a name gojo reserves" G clone "$(url other)" "$H/ACME/artifacts" --name x "${FAST[@]}"
  ok 'a reserved place is reserved in every spelling'
else
  echo '# skipped: letter-case tests need a disk that ignores case (the macOS default); this one tells acme from ACME'
  [[ $(registered tools) == "$H/ACME/tools" && $(registered platform) == "$H/acme/platform" ]] && ok 'on a disk where case matters, acme and ACME are two folders' || { cat "$R/config/settings.json"; fail 'case-sensitive disk'; }
fi

# ── 20. two runs that want one workspace name ───────────────────────────────
reset
G clone "$(url platform)" --name same "${FAST[@]}" > "$R/name-1.log" 2>&1 < /dev/null & one=$!
G clone "$(url other)" --name same "${FAST[@]}" > "$R/name-2.log" 2>&1 < /dev/null & two=$!
wait "$one"; a=$?; wait "$two"; b=$?
[[ $((a == 0)) -ne $((b == 0)) ]] || { cat "$R"/name-*.log; fail "one name, two organizations: $a $b"; }
found=("$H"/*/same); [[ ${#found[@]} == 1 && $(registered same) == "${found[0]}" ]] && ok 'of two clones with one name in two organizations, one wins and the other leaves no workspace behind' || { cat "$R"/name-*.log; ls -d "$H"/*/*; fail 'the loser left a workspace'; }
no_incoming 'two clones with one name'

reset; rm -f "$R/slow.pid"
node "$B/gojo.mjs" clone "$(url slow)" --name busy "${FAST[@]}" > "$R/slow.log" 2>&1 < /dev/null & held=$!
for _ in $(seq 100); do [[ -s "$R/slow.pid" ]] && break; sleep 0.1; done
[[ -s "$R/slow.pid" ]] || { cat "$R/slow.log"; kill "$held" 2> /dev/null; fail 'the slow clone did not start'; }
: > "$R/git.log"
refuse 'a name another clone is using' "another gojo (process $held) is making a workspace named 'busy'" G clone "$(url other)" --name busy "${FAST[@]}"
! grep -q '^clone' "$R/git.log" && [[ ! -e "$H/globex" ]] && ok 'a name that a running clone uses is refused before anything is fetched' || fail 'a used name was cloned'
refuse 'gojo new with that name' "is making a workspace named 'busy'" G new busy "${NEW[@]}"
refuse 'a directory with that name' "is making a workspace named 'busy'" G clone "$(url other)" "$R/cwd/busy" "${FAST[@]}"
[[ ! -e "$H/base/busy" && ! -e "$R/cwd/busy" ]] && ok 'gojo new and a clone to a directory refuse it too, and write nothing' || fail 'a used name was written'
run 'another name meanwhile' busy.log G clone "$(url platform)" "${FAST[@]}"
kill -KILL "$held"; wait "$held" 2> /dev/null; kill "$(cat "$R/slow.pid")" 2> /dev/null
run 'the name after a killed clone' busy2.log G clone "$(url other)" --name busy "${FAST[@]}"
[[ $(registered busy) == "$H/globex/busy" && ! -e "$R/state/workspace-names.json" ]] && ok 'a clone that was killed keeps no name' || { cat "$R/state/workspace-names.json"; fail 'a dead claim'; }

# ── 21. doctor before the first sync of this gojo ───────────────────────────
reset; mkold "$H/legacy"
run 'register the old workspace' doc1.log G workspaces add legacy "$H/legacy"
run 'sync the old workspace' doc2.log G sync --workspace "$H/legacy" "${FAST[@]:1}"
unignore() { # unignore RULE: take a line out of both ignore files of the old workspace
  local file
  for file in .gitignore .git/info/exclude; do
    grep -Fxq "$1" "$H/legacy/$file" || fail "no line $1 in $file"
    grep -Fxv "$1" "$H/legacy/$file" > "$R/ignore"; cp "$R/ignore" "$H/legacy/$file"
  done
}
unignore /.gojo/state/
before=$(cat "$H/legacy/.gitignore" "$H/legacy/.git/info/exclude")
G doctor --offline --workspace "$H/legacy" > "$R/doc3.log" 2>&1; rc=$?
[[ $rc == 0 && $(cat "$H/legacy/.gitignore" "$H/legacy/.git/info/exclude") == "$before" ]] && grep -Eq 'WARN .gitignore has no line /.gojo/state/ yet.*run gojo sync' "$R/doc3.log" \
  && ok 'a workspace that this gojo has not synced yet passes doctor, with a warning that names gojo sync' || { cat "$R/doc3.log"; fail "doctor before the first sync: $rc"; }
unignore /.claude/
G doctor --offline --workspace "$H/legacy" > "$R/doc4.log" 2>&1; rc=$?
[[ $rc != 0 ]] && grep -Fq 'FAIL .gitignore contains /.claude/' "$R/doc4.log" && ok 'a line that every gojo writes is still required' || { cat "$R/doc4.log"; fail 'a missing old rule passed'; }

cd "$R"
printf 'PASS: %s layout tests\n' "$pass"
