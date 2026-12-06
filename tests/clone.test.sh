#!/bin/bash
# gojo clone: destination rules, registration, default handling and the
# refusals. Local file:// fixture, isolated HOME/config/state, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-clone.XXXXXX")
R=$(cd "$R" && pwd -P)
trap 'rm -rf "$R"' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/cwd" "$R/gojohome"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
expect_fail() { # expect_fail LABEL PATTERN cmd...
  local label=$1 pattern=$2; shift 2
  "$@" > "$R/x.log" 2>&1 < /dev/null && { cat "$R/x.log"; fail "$label (unexpected success)"; }
  grep -Fq -- "$pattern" "$R/x.log" || { cat "$R/x.log"; fail "$label (missing '$pattern')"; }
  ok "$label"
}
registered() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=(s.workspaces||[]).find(w=>w.name===process.argv[2]);process.stdout.write(e?e.path:"")' "$GOJO_CONFIG_HOME/settings.json" "$1" 2>/dev/null; }
default_ws() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.workspace||"")' "$GOJO_CONFIG_HOME/settings.json" 2>/dev/null; }

# A shared team workspace: no commands to run, so the trust gate has nothing to show.
mkshared() { # mkshared DIR
  mkdir -p "$1/.gojo/profile"
  printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$1/.gojo/profile/gojo.json"
  printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$1/domain.json"
  git -C "$1" init -qb main && git -C "$1" add -A && git -C "$1" commit -qm shared
}
mkshared "$R/team-a"; mkshared "$R/team-b"
git clone -q --bare "$R/team-a" "$R/remote/team-a.git"
git clone -q --bare "$R/team-b" "$R/remote/team-b.git"
A="file://$R/remote/team-a.git"; Bu="file://$R/remote/team-b.git"

# 1. default destination: ./<repo-name> in the directory the command runs in
cd "$R/cwd"
G clone "$A" --trust > "$R/c1.log" 2>&1 < /dev/null || { cat "$R/c1.log"; fail 'clone into cwd'; }
[[ -f "$R/cwd/team-a/domain.json" && -d "$R/cwd/team-a/.git" ]] && ok 'clones into ./<repo-name> of the current directory' || fail 'no clone in cwd'
[[ $(registered team-a) == "$R/cwd/team-a" ]] && ok 'the clone is registered under its folder name, outside the gojo directory' || { cat "$R/c1.log"; fail "registry: $(registered team-a)"; }
[[ $(default_ws) == "$R/cwd/team-a" ]] && ok 'the first workspace becomes the default' || fail "default: $(default_ws)"

# 2. explicit directory, relative to cwd; a second workspace does not steal the default
G clone "$Bu" mine --trust > "$R/c2.log" 2>&1 < /dev/null || { cat "$R/c2.log"; fail 'clone into explicit dir'; }
[[ -f "$R/cwd/mine/domain.json" && $(registered mine) == "$R/cwd/mine" ]] && ok 'an explicit directory names the clone and the registry entry' || fail 'explicit dir'
[[ $(default_ws) == "$R/cwd/team-a" ]] && grep -Fq 'default stays' "$R/c2.log" && ok 'a later clone keeps the default unless --default is given' || { cat "$R/c2.log"; fail 'default stolen'; }

# 3. a registry name clash is refused before anything is cloned
cd "$R"
expect_fail 'a folder name already registered for another path is refused up front' 'is already registered at' G clone "$A" --home --trust
[[ ! -e "$R/gojohome/team-a" ]] && ok 'the refused clone left no directory behind' || fail 'stray clone after name clash'

# 4. --home puts it under the gojo directory whatever the cwd is
git clone -q --bare "$R/team-a" "$R/remote/solo.git"
G clone "file://$R/remote/solo.git" --home --default --trust > "$R/c4.log" 2>&1 < /dev/null || { cat "$R/c4.log"; fail 'clone --home'; }
[[ -f "$R/gojohome/solo/domain.json" && $(default_ws) == "$R/gojohome/solo" ]] && ok '--home clones under the gojo directory and --default switches the default' || { cat "$R/c4.log"; fail '--home'; }

# 5. refusals
expect_fail 'refuses a non-empty destination' 'already exists and is not empty' G clone "$A" "$R/cwd/team-a" --trust
expect_fail 'refuses to nest a workspace inside another one' 'would be inside the workspace' G clone "$Bu" "$R/cwd/team-a/inner" --trust
cd "$R/cwd/team-a"
expect_fail 'run from inside a workspace it refuses the default ./<name> too' 'would be inside the workspace' G clone "$Bu" --trust
cd "$R"
expect_fail '--home and a directory are mutually exclusive' 'mutually exclusive' G clone "$A" somewhere --home
expect_fail '--home belongs to clone only' '--home is only valid with gojo clone' G sync --home
expect_fail 'a missing URL is a usage error' 'usage: gojo clone' G clone
[[ ! -e "$R/cwd/team-a/inner" ]] && ok 'a refused clone leaves nothing behind' || fail 'leftover dir'

# 6. untrusted clone fails closed without a terminal and without --trust (shared content)
mkshared "$R/team-c"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false},"checks":[{"name":"probe","command":["true"],"failing":"x"}]}' > "$R/team-c/.gojo/profile/gojo.json"
git -C "$R/team-c" commit -qam checks; git clone -q --bare "$R/team-c" "$R/remote/team-c.git"
cd "$R/cwd"
expect_fail 'without a terminal and without --trust, shared commands are not run' 'is not trusted' G clone "file://$R/remote/team-c.git"
printf 'PASS: %s clone tests\n' "$pass"
