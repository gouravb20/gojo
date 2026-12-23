#!/bin/bash
# End-to-end CLI trust boundary tests. Everything is local: file:// Git
# fixtures, an APM stub, isolated HOME/config/state/secrets, no gateway.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-trust-cli.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-trust-cli.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/bin"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export APM_LOG="$R/apm-calls.log"
unset GOJO_WORKSPACE GOJO_PROFILE
SECRET='trust-cli-secret-value-123'
printf '{"TEST_TOKEN":"%s"}\n' "$SECRET" > "$GOJO_SECRETS_FILE"
MARKER="$R/profile-check-ran"
MARKER2="$R/profile-check-changed-ran"

cat > "$R/bin/apm" <<'STUB'
#!/bin/bash
printf '%s\n' "$*" >> "$APM_LOG"
if [ "${1:-}" = marketplace ] && [ "${2:-}" = list ]; then exit 0; fi
if [ "${1:-}" = install ] && [ -d "${2:-}" ]; then
  name=$(basename "$2")
  mkdir -p "$CLAUDE_CONFIG_DIR/skills/$name"
  printf '# staged plugin\n' > "$CLAUDE_CONFIG_DIR/skills/$name/SKILL.md"
fi
exit 0
STUB
chmod +x "$R/bin/apm"
export PATH="$R/bin:$PATH"
: > "$APM_LOG"

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
expect_fail() {
  local label=$1 pattern=$2
  shift 2
  "$@" > "$R/expected-failure.log" 2>&1 && { cat "$R/expected-failure.log"; fail "$label (unexpected success)"; }
  grep -Fq "$pattern" "$R/expected-failure.log" || { cat "$R/expected-failure.log"; fail "$label (missing error)"; }
  ok "$label"
}

# Shared workspace: a check, a user-global APM asset, and two Claude asset targets.
SHARED=$R/shared
PROF=$SHARED/.gojo/profile
mkdir -p "$PROF" "$SHARED/.gojo/hooks" "$SHARED/.gojo/claude"
node - "$PROF/gojo.json" "$MARKER" "$SECRET" <<'JS'
const fs = require('fs');
const [file, marker, secret] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({
  schemaVersion: 1, name: 'team', features: {}, sync: { plugins: false, mcp: false },
  checks: [{ name: 'probe', command: ['sh', '-c', `touch ${marker} # ${secret}`], failing: 'probe failed' }],
}, null, 2) + '\n');
JS
printf '%s\n' '{"plugins":[]}' > "$PROF/plugins.json"
printf '#!/bin/sh\nexit 0\n' > "$SHARED/.gojo/hooks/review-me.sh"
printf '%s\n' '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":".claude/hooks/review-me.sh"}]}]}}' > "$SHARED/.gojo/claude/settings.json"
node - "$SHARED/domain.json" <<'JS'
const fs = require('fs');
fs.writeFileSync(process.argv[2], JSON.stringify({
  schemaVersion: 1,
  profile: { name: 'team', source: 'workspace', path: '.gojo/profile' },
  repositories: { root: 'repos', items: [], submodules: false },
  skills: [
    { source: 'apm', package: 'someone/unreviewed-package#1.0.0' },
    { source: 'local', path: '.gojo/hooks', target: 'hooks' },
    { source: 'local', path: '.gojo/claude', target: 'claude' },
  ],
  mcp: { enabled: false, servers: [] },
}, null, 2) + '\n');
JS
git -C "$SHARED" init -qb main
git -C "$SHARED" config user.name Trust-Test
git -C "$SHARED" config user.email trust@example.invalid
git -C "$SHARED" add .
git -C "$SHARED" commit -qm 'shared executable fixture'
git clone -q "file://$SHARED" "$R/shared.git"

W=$R/workspace
expect_fail 'non-TTY init fails closed before all shared execution' 'review with gojo trust --show' \
  G init "file://$R/shared.git" --workspace "$W" </dev/null
[ ! -s "$APM_LOG" ] && [ ! -e "$MARKER" ] && [ ! -e "$W/.claude/hooks/review-me.sh" ] && [ ! -e "$W/.claude/settings.json" ] \
  && ok 'the refused init ran no APM, check or asset materialization' || fail 'an untrusted side effect ran'

G trust --show --json --workspace "$W" > "$R/show.json" 2> "$R/show.err" || { cat "$R/show.err"; fail 'trust --show --json'; }
node - "$R/show.json" "$W" <<'JS' || fail 'show JSON contract'
const fs = require('fs');
const d = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (d.schemaVersion !== 1 || fs.realpathSync(process.argv[3]) !== d.workspace || d.status !== 'untrusted') throw Error(JSON.stringify(d));
for (const key of ['surfaceDigest', 'recordedDigest', 'changed', 'entries', 'diff']) if (!(key in d)) throw Error(`missing ${key}`);
for (const kind of ['profile-source', 'profile-check', 'apm-install', 'hook-asset', 'claude-asset']) {
  if (!d.entries.some((e) => e.kind === kind)) throw Error(`missing ${kind}`);
}
JS
ok 'trust --show --json is one parseable document with provenance and entries'
! grep -Fq "$SECRET" "$R/show.json" && ok 'show output redacts credential-store values' || fail 'secret in show output'

G trust --workspace "$W" > "$R/trust.log" 2> "$R/trust.err" || { cat "$R/trust.log" "$R/trust.err"; fail 'explicit gojo trust'; }
grep -Fq 'recorded trust for ' "$R/trust.log" && ok 'bare gojo trust records without a TTY' || { cat "$R/trust.log"; fail 'record output'; }
# GNU first: GNU `stat -f` means filesystem status and exits 0, so it cannot be the probe.
[ "$(stat -c '%a' "$GOJO_STATE_DIR/trust.json" 2>/dev/null || stat -f '%Lp' "$GOJO_STATE_DIR/trust.json")" = 600 ] \
  && ok 'trust store is mode 0600' || fail 'trust store permissions'
! grep -Fq "$SECRET" "$GOJO_STATE_DIR/trust.json" && ok 'trust store contains no secret values' || fail 'secret in trust store'

G sync --workspace "$W" > "$R/sync1.log" 2>&1 || { cat "$R/sync1.log"; fail 'trusted sync'; }
[ -e "$W/.claude/hooks/review-me.sh" ] && [ -e "$W/.claude/settings.json" ] && grep -Fq 'install someone/unreviewed-package#1.0.0 -g -t claude' "$APM_LOG" \
  && ok 'trusted sync installs and materializes the reviewed surface' || { cat "$R/sync1.log" "$APM_LOG"; fail 'trusted side effects'; }
G setup -y --workspace "$W" > "$R/setup1.log" 2>&1 || { cat "$R/setup1.log"; fail 'trusted setup'; }
[ -e "$MARKER" ] && ok 'trusted setup runs the reviewed profile check' || fail 'profile check did not run'
G sync --workspace "$W" > "$R/sync2.log" 2>&1 || { cat "$R/sync2.log"; fail 'second trusted sync'; }
! grep -Eq 'Trust this workspace|would make gojo run|is not trusted' "$R/sync2.log" && ok 'an unchanged second run is silent about trust' || { cat "$R/sync2.log"; fail 'unexpected trust output'; }
G sync --no-plugins --workspace "$W" > "$R/no-plugins.log" 2>&1 || { cat "$R/no-plugins.log"; fail 'subset sync'; }
! grep -Eq 'Trust this workspace|is not trusted' "$R/no-plugins.log" && ok '--no-plugins after full trust uses subset semantics' || fail 'subset prompted'
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const r=d.workspaces[require("fs").realpathSync(process.argv[2])]; if(r.trustedBy!=="command") throw Error(JSON.stringify(r))' "$GOJO_STATE_DIR/trust.json" "$W" \
  && ok 'explicit command record has trustedBy command' || fail 'trustedBy command'

YESWS=$R/yes-workspace
expect_fail '-y alone never implies trust' 'is not trusted' \
  G init "file://$R/shared.git" -y --workspace "$YESWS" </dev/null
FLAGWS=$R/flag-workspace
G init "file://$R/shared.git" --trust --workspace "$FLAGWS" > "$R/flag-init.log" 2>&1 \
  || { cat "$R/flag-init.log"; fail 'init --trust'; }
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(d.workspaces[fs.realpathSync(process.argv[2])].trustedBy!=="flag")throw Error("not flag")' "$GOJO_STATE_DIR/trust.json" "$FLAGWS" \
  && ok 'init --trust proceeds and records trustedBy flag' || fail 'flag trust record'

# Change only the check. gojo.json is excluded from the profile tree hash, so
# the review must show that entry only and the new command must not run.
node - "$W/.gojo/profile/gojo.json" "$MARKER2" "$SECRET" <<'JS'
const fs = require('fs');
const [file, marker, secret] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(file, 'utf8'));
d.checks[0].command = ['sh', '-c', `touch ${marker} # ${secret}`];
fs.writeFileSync(file, JSON.stringify(d, null, 2) + '\n');
JS
G sync --workspace "$W" > "$R/changed.log" 2>&1 && { cat "$R/changed.log"; fail 'changed surface was trusted'; }
grep -Fq '~ probe:' "$R/changed.log" && ! grep -Fq 'Hooks - copied' "$R/changed.log" && ! grep -Fq 'Claude files - copied' "$R/changed.log" \
  && ok 'editing a check re-prompts with only the changed entry' || { cat "$R/changed.log"; fail 'changed diff'; }
expect_fail 'changed check cannot run under setup -y' 'is not trusted' G setup -y --workspace "$W" </dev/null
[ ! -e "$MARKER2" ] && ok 'the edited check did not run before re-review' || fail 'changed check ran'
G trust --show --json --workspace "$W" > "$R/changed.json" 2>/dev/null || fail 'changed show JSON'
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!d.changed||d.diff.changed.join()!=="profile-check:probe"||d.diff.added.length) throw Error(JSON.stringify(d))' "$R/changed.json" \
  && ok 'changed JSON identifies only profile-check:probe' || fail 'changed JSON diff'
G trust --workspace "$W" >/dev/null 2>&1 || fail 're-record changed surface'
G setup -y --workspace "$W" >/dev/null 2>&1 || fail 'setup after re-review'
[ -e "$MARKER2" ] && ok 'explicit re-review permits the edited check' || fail 'reviewed edit did not run'

G trust --revoke --json --workspace "$W" > "$R/revoke.json" 2>/dev/null || fail 'trust revoke'
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(d.revoked!==true||!d.workspace||Object.keys(d).length!==2) throw Error(JSON.stringify(d))' "$R/revoke.json" \
  && ok 'revoke JSON is exactly workspace plus revoked' || fail 'revoke JSON'
expect_fail 'revocation returns to the untrusted state' 'is not trusted' G sync --workspace "$W" </dev/null
G trust --revoke --json --workspace "$W" > "$R/revoke2.json" 2>/dev/null || fail 'second revoke'
grep -q '"revoked": false' "$R/revoke2.json" && ok 'revoking an absent record reports false' || fail 'second revoke JSON'

# --show itself is read-only; --trust cannot replace a corrupt store, while an
# explicit bare gojo trust can (after moving the bad file aside).
G trust --workspace "$W" >/dev/null 2>&1 || fail 'record before read-only check'
BEFORE=$(shasum "$GOJO_STATE_DIR/trust.json" | awk '{print $1}')
G trust --show --workspace "$W" >/dev/null 2>&1 || fail 'plain trust show'
AFTER=$(shasum "$GOJO_STATE_DIR/trust.json" | awk '{print $1}')
[ "$BEFORE" = "$AFTER" ] && ok 'trust --show never mutates the store' || fail 'show mutated store'
printf '{not-json\n' > "$GOJO_STATE_DIR/trust.json"
expect_fail '--trust refuses to replace a corrupt store' 'is not a valid gojo trust store' G sync --trust --workspace "$W" </dev/null
grep -q '^{not-json' "$GOJO_STATE_DIR/trust.json" && ok 'corrupt store remains after refused --trust' || fail 'corrupt store replaced by flag'
G trust --workspace "$W" > "$R/corrupt-recovery.log" 2>&1 || { cat "$R/corrupt-recovery.log"; fail 'bare trust corrupt recovery'; }
ls "$GOJO_STATE_DIR"/trust.json.corrupt-* >/dev/null 2>&1 && ok 'only bare gojo trust moves a corrupt store aside and records' || fail 'no corrupt backup'

# Upgrade migration: one resolvable workspace and one unresolved profile. A
# later retry must not auto-record the newly resolvable pending surface.
EXISTING=$R/existing
PENDING=$R/pending
git clone -q "file://$R/shared.git" "$EXISTING"
mkdir -p "$PENDING"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"missing","source":"workspace","path":".gojo/missing"}}' > "$PENDING/domain.json"
mkdir -p "$R/migration-config"
node - "$R/migration-config/settings.json" "$EXISTING" "$PENDING" <<'JS'
const fs = require('fs');
const [file, existing, pending] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({ workspace: existing, workspaces: [
  { name: 'existing', path: existing }, { name: 'pending', path: pending },
] }, null, 2) + '\n');
JS
MG() { GOJO_CONFIG_HOME="$R/migration-config" GOJO_STATE_DIR="$R/migration-state" node "$B/gojo.mjs" "$@"; }
MG trust --show --json --workspace "$EXISTING" > "$R/migration-show.json" 2> "$R/migration.err" || { cat "$R/migration.err"; fail 'migration command'; }
grep -Fc 'note: recorded trust for existing workspace existing; future changes will ask' "$R/migration.err" | grep -qx 1 \
  && ok 'migration records a registered workspace once with one note' || { cat "$R/migration.err"; fail 'migration note'; }
grep -Fq 'trust for existing workspace pending was not recorded' "$R/migration.err" && ok 'migration reports an unresolvable workspace as pending' || fail 'pending warning'
MG trust --show --json --workspace "$EXISTING" > /dev/null 2> "$R/migration2.err" || fail 'second migration show'
! grep -Fq 'recorded trust for existing workspace' "$R/migration2.err" && ok 'migration does not record or announce twice' || fail 'migration repeated'
mkdir -p "$PENDING/.gojo/missing"
cp "$EXISTING/.gojo/profile/gojo.json" "$EXISTING/.gojo/profile/plugins.json" "$PENDING/.gojo/missing/"
MG trust --show --json --workspace "$PENDING" > "$R/pending-show.json" 2> "$R/pending-retry.err" || { cat "$R/pending-retry.err"; fail 'pending retry show'; }
grep -Fq 'explicit review is required after the initial upgrade migration' "$R/pending-retry.err" && ok 'pending retry requires explicit review' || fail 'pending retry warning'
node - "$R/migration-state/trust.json" "$PENDING" "$R/pending-show.json" <<'JS' || fail 'pending retry auto-recorded'
const fs = require('fs');
const store = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (store.workspaces[fs.realpathSync(process.argv[3])]) throw Error('pending workspace was auto-recorded on retry');
const shown = JSON.parse(fs.readFileSync(process.argv[4], 'utf8'));
if (shown.status !== 'untrusted') throw Error(`unexpected ${shown.status}`);
JS
ok 'newly resolvable pending content remains untrusted'
MG trust --workspace "$PENDING" >/dev/null 2>&1 || fail 'explicit trust after pending migration'
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(d.workspaces[fs.realpathSync(process.argv[2])].trustedBy!=="command")throw Error("not explicit")' "$R/migration-state/trust.json" "$PENDING" \
  && ok 'explicit gojo trust resolves a pending migration' || fail 'pending explicit record'

# Git-subdir plugins are fetched/staged before the gate, but installation waits.
PLUGINREPO=$R/plugin-repo
mkdir -p "$PLUGINREPO/plugin/.apm/skills/demo"
printf '# demo plugin\n' > "$PLUGINREPO/plugin/.apm/skills/demo/SKILL.md"
git -C "$PLUGINREPO" init -qb main
git -C "$PLUGINREPO" config user.name Trust-Test
git -C "$PLUGINREPO" config user.email trust@example.invalid
git -C "$PLUGINREPO" add . && git -C "$PLUGINREPO" commit -qm plugin
GPWS=$R/git-plugin-workspace
mkdir -p "$GPWS/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":true,"mcp":false}}' > "$GPWS/.gojo/profile/gojo.json"
node - "$GPWS/.gojo/profile/plugins.json" "$PLUGINREPO" <<'JS'
const fs = require('fs');
const [file, repo] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({ plugins: [{ name: 'demo', kind: 'git-subdir', repo, ref: 'main', path: 'plugin' }] }, null, 2) + '\n');
JS
node - "$GPWS/domain.json" <<'JS'
const fs = require('fs');
fs.writeFileSync(process.argv[2], JSON.stringify({
  schemaVersion: 1, profile: { name: 'team', source: 'workspace', path: '.gojo/profile' },
  repositories: { root: 'repos', items: [], submodules: false }, skills: [], mcp: { enabled: false, servers: [] },
}, null, 2) + '\n');
JS
APM_BEFORE=$(wc -l < "$APM_LOG")
expect_fail 'Git plugin stages but fails closed before installation' 'is not trusted' G sync --workspace "$GPWS" </dev/null
[ "$(wc -l < "$APM_LOG")" = "$APM_BEFORE" ] && [ ! -e "$CLAUDE_CONFIG_DIR/skills/demo/SKILL.md" ] \
  && ok 'Git plugin prepare runs no APM or Claude write' || fail 'Git plugin executed before trust'
G sync --trust --workspace "$GPWS" > "$R/git-plugin.log" 2>&1 || { cat "$R/git-plugin.log"; fail 'trusted Git plugin sync'; }
[ -e "$CLAUDE_CONFIG_DIR/skills/demo/SKILL.md" ] && ok 'trusted Git plugin execute installs the staged tree' || fail 'Git plugin not installed'
G trust --show --json --workspace "$GPWS" > "$R/git-plugin-show.json" 2>/dev/null || fail 'Git plugin show'
node - "$R/git-plugin-show.json" <<'JS' || fail 'Git plugin trust entry'
const d = JSON.parse(require('fs').readFileSync(process.argv[2], 'utf8'));
const e = d.entries.find((x) => x.kind === 'git-plugin');
if (d.status !== 'trusted' || !e?.commit || !e?.contentSha256) throw Error(JSON.stringify(d));
JS
ok 'Git plugin surface carries immutable commit and staged tree hash across processes'

# Several git-subdir plugins: installing each must not uninstall the ones before it.
# This APM stub keeps ~/.apm/apm.yml like the real one, and uninstall removes the skill.
mkdir -p "$PLUGINREPO/plugin2/.apm/skills/second"
printf '# second plugin\n' > "$PLUGINREPO/plugin2/.apm/skills/second/SKILL.md"
git -C "$PLUGINREPO" add . && git -C "$PLUGINREPO" commit -qm plugin2
YMLAPM=$R/yml-apm-bin; mkdir -p "$YMLAPM"
cat > "$YMLAPM/apm" <<'STUB'
#!/bin/bash
yml="$HOME/.apm/apm.yml"; mkdir -p "$HOME/.apm"; touch "$yml"
printf '%s\n' "$*" >> "$APM_LOG"
if [ "${1:-}" = install ] && [[ "${2:-}" == acme/missing* ]]; then echo 'No registry configured' >&2; exit 1; fi
if [ "${1:-}" = install ] && [ -d "${2:-}" ]; then
  name=$(basename "$2")
  mkdir -p "$CLAUDE_CONFIG_DIR/skills/$name" && printf '# staged plugin\n' > "$CLAUDE_CONFIG_DIR/skills/$name/SKILL.md"
  grep -Fxq "    - $2" "$yml" || printf '    - %s\n' "$2" >> "$yml"
elif [ "${1:-}" = uninstall ]; then
  rm -rf "$CLAUDE_CONFIG_DIR/skills/$(basename "$2")"
  grep -Fxv "    - $2" "$yml" > "$yml.new"; mv "$yml.new" "$yml"
fi
exit 0
STUB
chmod +x "$YMLAPM/apm"
# A stale entry from an older stage directory is still removed.
mkdir -p "$HOME/.apm" && printf '    - %s\n' "$GOJO_STATE_DIR/plugins/staged/retired" >> "$HOME/.apm/apm.yml"
node - "$GPWS/.gojo/profile/plugins.json" "$PLUGINREPO" <<'JS'
const fs = require('fs');
const [file, repo] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({ plugins: [
  { name: 'demo', kind: 'git-subdir', repo, ref: 'main', path: 'plugin' },
  { name: 'second', kind: 'git-subdir', repo, ref: 'main', path: 'plugin2' }] }, null, 2) + '\n');
JS
PATH="$YMLAPM:$PATH" G sync --update-lock --trust --workspace "$GPWS" > "$R/git-plugins-two.log" 2>&1 || { cat "$R/git-plugins-two.log"; fail 'sync with two Git plugins'; }
[ -e "$CLAUDE_CONFIG_DIR/skills/demo/SKILL.md" ] && [ -e "$CLAUDE_CONFIG_DIR/skills/second/SKILL.md" ] \
  && ok 'installing a second Git plugin keeps the first installed' || { cat "$R/git-plugins-two.log"; ls "$CLAUDE_CONFIG_DIR/skills"; fail 'a Git plugin uninstalled another'; }
grep -Fq 'removing stale local APM entry: retired' "$R/git-plugins-two.log" && ! grep -Fq 'removing stale local APM entry: demo' "$R/git-plugins-two.log" \
  && ok 'only stale stage entries are removed from APM' || { cat "$R/git-plugins-two.log"; fail 'stale entry handling'; }
# Both plugins share one source: one commit deep, with only their two folders checked out.
mkdir -p "$PLUGINREPO/unrelated" && printf 'not needed\n' > "$PLUGINREPO/unrelated/big.bin"
git -C "$PLUGINREPO" add . && git -C "$PLUGINREPO" commit -qm unrelated
PATH="$YMLAPM:$PATH" G sync --update-lock --trust --workspace "$GPWS" > "$R/git-plugins-sparse.log" 2>&1 || { cat "$R/git-plugins-sparse.log"; fail 'sync after an unrelated folder was added'; }
PSRC=$(ls -d "$GOJO_STATE_DIR"/plugins/sources/plugin-repo-main-* | head -1)
[[ $(git -C "$PSRC" rev-parse --is-shallow-repository) == true && -d "$PSRC/plugin" && -d "$PSRC/plugin2" && ! -e "$PSRC/unrelated" ]] \
  && ok 'a plugin source is fetched one commit deep with only the plugin folders checked out' \
  || { ls -la "$PSRC"; git -C "$PSRC" sparse-checkout list; fail 'plugin source is not shallow and sparse'; }

# A plugin whose registry login is missing must not abort the sync: the other
# plugins and the rest of the workspace are still set up, and the exit code
# still says the setup is incomplete.
node - "$GPWS/.gojo/profile/plugins.json" "$PLUGINREPO" <<'JS'
const fs = require('fs');
const [file, repo] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({ plugins: [
  { name: 'demo', kind: 'git-subdir', repo, ref: 'main', path: 'plugin' },
  { name: 'second', kind: 'git-subdir', repo, ref: 'main', path: 'plugin2' },
  { name: 'needs-login', kind: 'apm', package: 'acme/missing#1.0.0', hint: 'run jf setup apm first' }] }, null, 2) + '\n');
JS
PATH="$YMLAPM:$PATH" G sync --update-lock --trust --workspace "$GPWS" > "$R/plugin-warn.log" 2>&1
[[ $? -eq 1 ]] && ok 'a failed plugin still leaves a non-zero exit code' || { cat "$R/plugin-warn.log"; fail 'a failed plugin did not set the exit code'; }
grep -Fq 'warning: not installed: needs-login (the messages above say why; re-run gojo setup once fixed)' "$R/plugin-warn.log" \
  && grep -Fq 'domain sync complete' "$R/plugin-warn.log" && ! grep -q '^error:' "$R/plugin-warn.log" \
  && ok 'a failed mandatory plugin is a warning and the sync still completes' || { cat "$R/plugin-warn.log"; fail 'a plugin failure aborted the sync'; }
[[ -e "$CLAUDE_CONFIG_DIR/skills/demo/SKILL.md" && -e "$CLAUDE_CONFIG_DIR/skills/second/SKILL.md" && -f "$GPWS/domain.lock.json" ]] \
  && ok 'the other plugins are installed and the lock is written anyway' || { cat "$R/plugin-warn.log"; fail 'other plugins or lock missing'; }
PATH="$YMLAPM:$PATH" G sync --update-lock --trust --workspace "$GPWS" > "$R/plugin-warn2.log" 2>&1
grep -Fq 'warning: not installed: needs-login' "$R/plugin-warn2.log" && ok 're-running still warns instead of failing' || { cat "$R/plugin-warn2.log"; fail 're-run after a plugin failure'; }

# Fresh local creation follows the PLAN/module contract: record its selected
# creation surface as trustedBy new (unlike cloning a shared workspace).
NEWENV=$R/new-env
mkdir -p "$NEWENV"
node - "$NEWENV/gojo.json" "$R/new-check-ran" <<'JS'
const fs = require('fs');
const [file, marker] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, name: 'new-env', features: {}, sync: { plugins: false, mcp: false },
  checks: [{ name: 'new-probe', command: ['sh', '-c', `touch ${marker}`] }] }, null, 2) + '\n');
JS
printf '%s\n' '{"plugins":[]}' > "$NEWENV/plugins.json"
G new created --env-from "$NEWENV" --path "$R/created" --no-plugins > "$R/created.log" 2>&1 \
  || { cat "$R/created.log"; fail 'checks-bearing gojo new creation'; }
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(d.workspaces[fs.realpathSync(process.argv[2])].trustedBy!=="new")throw Error("not new")' "$GOJO_STATE_DIR/trust.json" "$R/created" \
  && ok 'fresh gojo new records its creation surface as trustedBy new' || fail 'creation trust record'
G setup -y --workspace "$R/created" > "$R/created-setup.log" 2>&1 || { cat "$R/created-setup.log"; fail 'setup created workspace'; }
[ -e "$R/new-check-ran" ] && ok 'the creation record covers the selected profile check' || fail 'creation check did not run'

# The bundled base has no executable surface and never prompts.
G new plain --path "$R/plain" --no-plugins > "$R/base-new.log" 2>&1 || { cat "$R/base-new.log"; fail 'base new'; }
! grep -Eq 'Trust this workspace|is not trusted' "$R/base-new.log" && ok 'bundled base empty surface proceeds without prompting' || fail 'base trust output'

# Declared tools are part of the trust surface. Editing a tool after trust
# forces a fresh review: without a terminal setup fails closed before it probes
# or installs anything, even with -y --install-tools; under a terminal it asks
# again and "n" runs nothing; only an explicit re-review lets the edit run.
TOOLWS=$R/tool-workspace
TOOLMARK=$R/tool-install-ran
TOOLCHECK=$R/tool-check-ran
mkdir -p "$TOOLWS/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$TOOLWS/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[]}' > "$TOOLWS/.gojo/profile/plugins.json"
tool_domain() { # tool_domain CHECK-JSON INSTALL-JSON
  node - "$TOOLWS/domain.json" "$1" "$2" <<'JS'
const fs = require('fs');
const [file, check, install] = process.argv.slice(2);
fs.writeFileSync(file, JSON.stringify({
  schemaVersion: 1, profile: { name: 'team', source: 'workspace', path: '.gojo/profile' },
  repositories: { root: 'repos', items: [], submodules: false }, skills: [], mcp: { enabled: false, servers: [] },
  tools: [{ name: 'teamcli', check: JSON.parse(check), install: JSON.parse(install) }],
}, null, 2) + '\n');
JS
}
tool_domain '["gojo-test-teamcli-absent","--version"]' '["sh","-c","echo reviewed-installer"]'
G trust --show --workspace "$TOOLWS" > "$R/tool-show.log" 2>&1
grep -Fq 'Tools - gojo setup runs each check' "$R/tool-show.log" && grep -Fq 'teamcli: check gojo-test-teamcli-absent --version; install sh -c' "$R/tool-show.log" \
  && ok 'trust --show lists a declared tool with its check and install command' || { cat "$R/tool-show.log"; fail 'tool in trust --show'; }
G trust --workspace "$TOOLWS" >/dev/null 2>&1 || fail 'record tool workspace'
# The installer runs but leaves teamcli missing, so setup reports it and exits 1.
G setup -y --install-tools --no-mcp --workspace "$TOOLWS" > "$R/tool-setup1.log" 2>&1 </dev/null && { cat "$R/tool-setup1.log"; fail 'setup exited 0 with a tool still missing'; }
grep -Fq 'installing teamcli: sh -c echo reviewed-installer' "$R/tool-setup1.log" && grep -Fq 'not installed: teamcli' "$R/tool-setup1.log" \
  && ok 'a reviewed tool install runs with --install-tools; a tool still missing after it fails setup' || { cat "$R/tool-setup1.log"; fail 'reviewed install'; }

tool_domain '["gojo-test-teamcli-absent","--version"]' "[\"sh\",\"-c\",\"touch $TOOLMARK\"]"
expect_fail 'an edited tool install fails closed under setup -y --install-tools' 'is not trusted' \
  G setup -y --install-tools --no-mcp --workspace "$TOOLWS" </dev/null
[ ! -e "$TOOLMARK" ] && ok 'the edited install command did not run before re-review' || fail 'edited tool install ran'
G trust --show --json --workspace "$TOOLWS" > "$R/tool-changed.json" 2>/dev/null || fail 'tool changed show JSON'
node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!d.changed||d.diff.changed.join()!=="tool:teamcli"||d.diff.added.length) throw Error(JSON.stringify(d.diff))' "$R/tool-changed.json" \
  && ok 'trust --show --json names only tool:teamcli as changed' || fail 'tool changed diff'
if command -v expect >/dev/null 2>&1; then
  expect -c "set timeout 90; log_file -noappend $R/tool-tty.log; spawn node $B/gojo.mjs setup --install-tools --no-mcp --workspace $TOOLWS; expect \"Trust this workspace and run these? \\[y/N\\]\"; send \"n\\r\"; expect eof; catch wait result; exit [lindex \$result 3]" >/dev/null 2>&1 \
    && { cat "$R/tool-tty.log"; fail 'declined tool re-review succeeded'; }
  grep -Fq '~ teamcli: check gojo-test-teamcli-absent --version; install sh -c' "$R/tool-tty.log" && grep -Fq 'Trust this workspace and run these? [y/N]' "$R/tool-tty.log" \
    && ok 'under a terminal the edited tool forces a fresh trust prompt showing the new command' || { cat "$R/tool-tty.log"; fail 'tool TTY prompt'; }
  [ ! -e "$TOOLMARK" ] && ok 'answering n to the fresh prompt runs nothing' || fail 'declined tool install ran'
else
  echo 'skip - interactive tool re-review test needs expect(1)'
fi

tool_domain "[\"sh\",\"-c\",\"touch $TOOLCHECK\"]" '["sh","-c","echo reviewed-installer"]'
expect_fail 'an edited tool check fails closed under setup -y' 'is not trusted' G setup -y --no-mcp --workspace "$TOOLWS" </dev/null
[ ! -e "$TOOLCHECK" ] && ok 'the edited check command did not run before re-review' || fail 'edited tool check ran'
tool_domain '["gojo-test-teamcli-absent","--version"]' "[\"sh\",\"-c\",\"touch $TOOLMARK\"]"
G trust --workspace "$TOOLWS" >/dev/null 2>&1 || fail 're-record edited tool'
G setup -y --install-tools --no-mcp --workspace "$TOOLWS" > "$R/tool-setup2.log" 2>&1 </dev/null && { cat "$R/tool-setup2.log"; fail 'setup after tool re-review exited 0 with teamcli missing'; }
grep -Fq 'not installed: teamcli' "$R/tool-setup2.log" || { cat "$R/tool-setup2.log"; fail 'setup after tool re-review'; }
[ -e "$TOOLMARK" ] && ok 'after explicit re-review the edited install runs' || { cat "$R/tool-setup2.log"; fail 'reviewed tool edit did not run'; }

# Real TTY: describe first, then the exact question; yes records trustedBy prompt.
if command -v expect >/dev/null 2>&1; then
  TTYWS=$R/tty-workspace
  expect -c "set timeout 90; log_file -noappend $R/tty.log; spawn node $B/gojo.mjs init file://$R/shared.git --workspace $TTYWS; expect \"Trust this workspace and run these? \\[y/N\\]\"; send \"y\\r\"; expect eof; catch wait result; exit [lindex \$result 3]" >/dev/null 2>&1 \
    || { cat "$R/tty.log"; fail 'interactive trust init'; }
  grep -Fq 'would make gojo run or install on this machine:' "$R/tty.log" && ok 'TTY prompt shows describe lines before the exact question' || fail 'TTY describe'
  node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(d.workspaces[fs.realpathSync(process.argv[2])].trustedBy!=="prompt")throw Error("not prompt")' "$GOJO_STATE_DIR/trust.json" "$TTYWS" \
    && ok 'TTY yes records trustedBy prompt' || fail 'TTY trustedBy'
else
  echo 'skip - interactive TTY trust test needs expect(1)'
fi

echo "PASS: $pass gojo trust CLI tests"
