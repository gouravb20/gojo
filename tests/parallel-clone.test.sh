#!/bin/bash
# Declared repositories are cloned in parallel (GOJO_CLONE_JOBS), blobless by
# default (GOJO_FULL_CLONE=1 for full clones), with one retry per clone. One
# failure does not stop the others, and a re-run clones only what is missing.
# Local file:// fixture, isolated HOME/config/state, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-parallel-clone.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-parallel-clone.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ -n ${KEEP:-} ]] || { r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/cwd" "$R/gojohome" "$R/bin"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_MCP_PORT=39941
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CLONE_JOBS GOJO_FULL_CLONE

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

# A git wrapper that records how many clones run at the same time. Each clone
# holds a marker for a second, so overlapping clones see each other.
REAL_GIT=$(command -v git)
cat > "$R/bin/git" <<SH
#!/bin/bash
if [[ "\${1:-}" == clone ]]; then
  mkdir -p "$R/active"; touch "$R/active/\$\$"
  ls "$R/active" | wc -l | tr -d ' ' >> "$R/concurrency.log"
  sleep 1
  "$REAL_GIT" "\$@"; rc=\$?
  rm -f "$R/active/\$\$"
  exit \$rc
fi
exec "$REAL_GIT" "\$@"
SH
chmod +x "$R/bin/git"
max_concurrency() { sort -n "$R/concurrency.log" | tail -1; }

mkremote() { # mkremote NAME: a bare remote that allows partial clone
  git init -qb main "$R/src/$1" && printf '%s\n' "$1" > "$R/src/$1/README" \
    && git -C "$R/src/$1" add -A && git -C "$R/src/$1" commit -qm "$1" \
    && git clone -q --bare "$R/src/$1" "$R/remote/$1.git" && git -C "$R/remote/$1.git" config uploadpack.allowFilter true
}
mkworkspace() { # mkworkspace NAME REPO... : a shared inventory workspace declaring the repos
  local name=$1; shift
  local dir="$R/ws-src/$name"
  mkdir -p "$dir/.gojo/profile"
  printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$dir/.gojo/profile/gojo.json"
  node - "$dir/domain.json" "$R/remote" "$@" <<'JS'
const fs = require('fs');
const [file, remote, ...repos] = process.argv.slice(2);
const items = repos.map((name) => ({ path: `repos/team/${name}`, repo: `file://${remote}/${name}.git`, ref: 'main' }));
fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, profile: { name: 'team', source: 'workspace', path: '.gojo/profile' },
  repositories: { root: 'repos', items, submodules: false }, mcp: { enabled: false, servers: [] } }, null, 2) + '\n');
JS
  git -C "$dir" init -qb main && git -C "$dir" add -A && git -C "$dir" commit -qm "$name"
  git clone -q --bare "$dir" "$R/remote/$name.git"
}

for n in r1 r2 r3 r4 r5 r6; do mkremote "$n"; done
mkworkspace six r1 r2 r3 r4 r5 r6
cd "$R/cwd"

# 1. Six repositories, three at a time: never more than three clones overlap, and more than one does.
: > "$R/concurrency.log"
PATH="$R/bin:$PATH" GOJO_CLONE_JOBS=3 G clone "file://$R/remote/six.git" --trust > "$R/c1.log" 2>&1 < /dev/null \
  || { cat "$R/c1.log"; fail 'clone of a workspace with six repositories'; }
WS="$R/gojohome/team/six"
for n in r1 r2 r3 r4 r5 r6; do [[ -d "$WS/repos/team/$n/.git" && -f "$WS/repos/team/$n/README" ]] || { cat "$R/c1.log"; fail "repos/team/$n was not cloned"; }; done
ok 'every declared repository is cloned and checked out'
grep -Fq 'cloning 6 repositories, 3 at a time' "$R/c1.log" && grep -Fq '[6/6] cloned repos/team/' "$R/c1.log" \
  && ok 'the output says how many clone at once and counts them off' || { cat "$R/c1.log"; fail 'clone progress lines'; }
peak=$(max_concurrency)
[[ $peak -ge 2 && $peak -le 3 ]] && ok "clones overlap, at most GOJO_CLONE_JOBS at a time (peak $peak)" || { cat "$R/concurrency.log"; fail "peak concurrency $peak, expected 2-3"; }

# 2. Blobless by default: full history, file contents fetched when needed.
[[ $(git -C "$WS/repos/team/r1" config remote.origin.partialclonefilter) == blob:none ]] \
  && ok 'clones are blobless by default' || fail 'clone is not blobless'
[[ $(git -C "$WS/repos/team/r1" rev-parse --is-shallow-repository) == false ]] \
  && ok 'a blobless clone keeps the full history (not shallow)' || fail 'clone is shallow'
[[ -f "$WS/domain.lock.json" ]] && node -e 'const l=require(process.argv[1]); if(Object.keys(l.repositories).length!==6) process.exit(1)' "$WS/domain.lock.json" \
  && ok 'the lock records all six repositories' || fail 'lock after parallel clone'

# 3. GOJO_FULL_CLONE=1 restores full clones; GOJO_CLONE_JOBS=1 clones one at a time.
: > "$R/concurrency.log"
PATH="$R/bin:$PATH" GOJO_CLONE_JOBS=1 GOJO_FULL_CLONE=1 G clone "file://$R/remote/six.git" "$R/cwd/serial" --trust > "$R/c3.log" 2>&1 < /dev/null \
  || { cat "$R/c3.log"; fail 'serial full clone'; }
[[ -z $(git -C "$R/cwd/serial/repos/team/r1" config remote.origin.partialclonefilter) ]] \
  && ok 'GOJO_FULL_CLONE=1 makes full clones' || fail 'GOJO_FULL_CLONE=1 still made a blobless clone'
[[ $(max_concurrency) -eq 1 ]] && grep -Fq 'cloning 6 repositories, 1 at a time' "$R/c3.log" \
  && ok 'GOJO_CLONE_JOBS=1 clones one repository at a time' || { cat "$R/concurrency.log"; fail 'GOJO_CLONE_JOBS=1 overlapped'; }

# 4. A bad GOJO_CLONE_JOBS is refused with the allowed range.
GOJO_CLONE_JOBS=0 G clone "file://$R/remote/six.git" "$R/cwd/badjobs" --trust > "$R/c4.log" 2>&1 < /dev/null \
  && { cat "$R/c4.log"; fail 'GOJO_CLONE_JOBS=0 was accepted'; }
grep -Fq 'GOJO_CLONE_JOBS must be a whole number from 1 to 32' "$R/c4.log" \
  && ok 'GOJO_CLONE_JOBS=0 is refused with the allowed range' || { cat "$R/c4.log"; fail 'GOJO_CLONE_JOBS message'; }

# 5. One repository that cannot be cloned: the others still are, the failure is
#    retried once and reported, and a re-run clones only what is missing.
mkworkspace gap r1 r2 missing r4
: > "$R/concurrency.log"
PATH="$R/bin:$PATH" G clone "file://$R/remote/gap.git" "$R/cwd/gap" --trust > "$R/c5.log" 2>&1 < /dev/null \
  && { cat "$R/c5.log"; fail 'a missing repository did not fail the clone'; }
GAP="$R/cwd/gap"
[[ -d "$GAP/repos/team/r1/.git" && -d "$GAP/repos/team/r2/.git" && -d "$GAP/repos/team/r4/.git" ]] \
  && ok 'one failing repository does not stop the others' || { cat "$R/c5.log"; fail 'other repositories were not cloned'; }
[[ ! -e "$GAP/repos/team/missing" ]] && ok 'the failed clone leaves nothing behind' || fail 'failed clone left a folder'
grep -Fq 'repos/team/missing: clone failed, retrying once' "$R/c5.log" && grep -Fq 'could not clone' "$R/c5.log" \
  && ok 'the failure is retried once, then reported' || { cat "$R/c5.log"; fail 'retry and report'; }
[[ $(grep -c '' "$R/concurrency.log") -eq 6 ]] && ok 'only the failing repository is attempted twice' || { cat "$R/concurrency.log"; fail 'unexpected clone attempts'; }
mkremote missing
: > "$R/concurrency.log"
PATH="$R/bin:$PATH" G sync --update-lock --trust --workspace "$GAP" > "$R/c5b.log" 2>&1 < /dev/null \
  || { cat "$R/c5b.log"; fail 're-run after the remote appeared'; }
[[ -d "$GAP/repos/team/missing/.git" && $(grep -c '' "$R/concurrency.log") -eq 1 ]] \
  && ok 'a re-run clones only the repository that was missing' || { cat "$R/c5b.log" "$R/concurrency.log"; fail 're-run clone set'; }

# 6. Locked Git plugins on a fresh machine: the sources are fetched at the same
#    time, one commit deep, and plugins from one repository share a sparse source.
mkplugins() { # mkplugins NAME FOLDER... : a plugin repository with one skill per folder
  local name=$1; shift
  git init -qb main "$R/src/$name"
  for f in "$@"; do mkdir -p "$R/src/$name/$f/.apm/skills/$f" && printf '# %s\n' "$f" > "$R/src/$name/$f/.apm/skills/$f/SKILL.md"; done
  mkdir -p "$R/src/$name/unrelated" && printf 'not needed\n' > "$R/src/$name/unrelated/big.bin"
  git -C "$R/src/$name" add -A && git -C "$R/src/$name" commit -qm "$name" \
    && git clone -q --bare "$R/src/$name" "$R/remote/$name.git" && git -C "$R/remote/$name.git" config uploadpack.allowFilter true
}
mkplugins pa alpha beta
mkplugins pb gamma
PUB="$R/ws-src/plugged"
mkdir -p "$PUB/.gojo/profile" "$R/apmbin"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":true,"mcp":false}}' > "$PUB/.gojo/profile/gojo.json"
node - "$PUB/.gojo/profile/plugins.json" "$R/remote" <<'JS'
const fs = require('fs');
const [file, remote] = process.argv.slice(2);
const p = (name, repo, folder) => ({ name, kind: 'git-subdir', repo: `file://${remote}/${repo}.git`, ref: 'main', path: folder, mandatory: true });
fs.writeFileSync(file, JSON.stringify({ plugins: [p('alpha', 'pa', 'alpha'), p('beta', 'pa', 'beta'), p('gamma', 'pb', 'gamma')] }, null, 2) + '\n');
JS
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$PUB/domain.json"
# The publisher locks the plugins; this APM stub only deploys the staged skill.
cat > "$R/apmbin/apm" <<'STUB'
#!/bin/bash
if [ "${1:-}" = install ] && [ -d "${2:-}" ]; then
  name=$(basename "$2"); mkdir -p "$CLAUDE_CONFIG_DIR/skills/$name" && printf '# %s\n' "$name" > "$CLAUDE_CONFIG_DIR/skills/$name/SKILL.md"
fi
exit 0
STUB
chmod +x "$R/apmbin/apm"
git -C "$PUB" init -qb main && git -C "$PUB" add -A && git -C "$PUB" commit -qm plugged
PATH="$R/apmbin:$PATH" GOJO_STATE_DIR="$R/pubstate" G sync --update-lock --trust --workspace "$PUB" > "$R/c6pub.log" 2>&1 < /dev/null \
  || { cat "$R/c6pub.log"; fail 'publisher could not lock the plugins'; }
git -C "$PUB" add -A && git -C "$PUB" commit -qm lock && git clone -q --bare "$PUB" "$R/remote/plugged.git"
# A later plugin commit must not be picked up: the clone uses the locked one.
printf 'later\n' > "$R/src/pa/alpha/later.txt" && git -C "$R/src/pa" add -A && git -C "$R/src/pa" commit -qm later && git -C "$R/src/pa" push -q "$R/remote/pa.git" main
LOCKED_PA=$(node -e 'const l=require(process.argv[1]);console.log(l.packages.find(p=>p.name==="profile:alpha").commit)' "$PUB/domain.lock.json")
cat > "$R/bin/git" <<SH
#!/bin/bash
if [[ "\${3:-}" == fetch ]]; then
  mkdir -p "$R/factive"; touch "$R/factive/\$\$"
  ls "$R/factive" | wc -l | tr -d ' ' >> "$R/fetch-concurrency.log"
  sleep 1
  "$REAL_GIT" "\$@"; rc=\$?
  rm -f "$R/factive/\$\$"
  exit \$rc
fi
exec "$REAL_GIT" "\$@"
SH
: > "$R/fetch-concurrency.log"
PATH="$R/bin:$R/apmbin:$PATH" G clone "file://$R/remote/plugged.git" "$R/cwd/plugged" --trust > "$R/c6.log" 2>&1 < /dev/null \
  || { cat "$R/c6.log"; fail 'fresh clone with locked Git plugins'; }
SRC_PA=$(ls -d "$GOJO_STATE_DIR"/plugins/sources/pa-main-* | head -1)
SRC_PB=$(ls -d "$GOJO_STATE_DIR"/plugins/sources/pb-main-* | head -1)
grep -Fq "fetching alpha, beta from file://$R/remote/pa.git for locked commit" "$R/c6.log" \
  && ok 'plugins from one repository are fetched once, together' || { cat "$R/c6.log"; fail 'shared plugin source fetch line'; }
[[ $(sort -n "$R/fetch-concurrency.log" | tail -1) -ge 2 ]] \
  && ok 'the two plugin sources are fetched at the same time' || { cat "$R/fetch-concurrency.log"; fail 'plugin sources fetched one after another'; }
[[ $(git -C "$SRC_PA" rev-parse HEAD) == "$LOCKED_PA" && ! -e "$SRC_PA/alpha/later.txt" ]] \
  && ok 'the plugin source is at the locked commit, not the branch tip' || fail 'plugin source is not at the locked commit'
[[ $(git -C "$SRC_PA" rev-parse --is-shallow-repository) == true && -d "$SRC_PA/alpha" && -d "$SRC_PA/beta" && ! -e "$SRC_PA/unrelated" \
   && -d "$SRC_PB/gamma" && ! -e "$SRC_PB/unrelated" ]] \
  && ok 'plugin sources are one commit deep with only their plugin folders' || { ls -la "$SRC_PA" "$SRC_PB"; fail 'plugin sources are not shallow and sparse'; }
for n in alpha beta gamma; do [[ -f "$GOJO_STATE_DIR/plugins/staged/$n/.apm/skills/$n/SKILL.md" ]] || { cat "$R/c6.log"; fail "plugin $n was not staged"; }; done
ok 'every locked plugin is staged from its sparse source'

echo "PASS: $pass parallel clone tests"
