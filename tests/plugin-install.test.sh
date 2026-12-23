#!/bin/bash
# The official gojo plugin is installed through Claude's CLI only after trust
# and explicit consent. A stateful fake Claude covers success, refusal and the
# standalone fallback without a network or a real Claude configuration.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-plugin-install.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-plugin-install.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
NODE=$(command -v node)
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
mkdir -p "$R/home" "$R/fake" "$R/fake-state"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/home/.gojo.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GOJO_WORKSPACE_HOME="$R/home/gojo" GIT_CONFIG_GLOBAL="$R/home/.gitconfig" GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
export FAKE_CLAUDE_DIR="$R/fake-state"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_CONFIG_HOME GOJO_AGENT GOJO_NO_WRAP GOJO_HERDR
printf '#!/bin/bash\nexec "%s" "%s/gojo.mjs" "$@"\n' "$NODE" "$SOURCE" > "$R/fake/gojo"; chmod +x "$R/fake/gojo"
cat > "$R/fake/claude" <<'FAKE'
#!/bin/bash
d=$FAKE_CLAUDE_DIR
printf '%s\n' "$*" >> "$d/argv.log"
printf '%s|%s\n' "${CLAUDE_CONFIG_DIR:-}" "$PWD" >> "$d/env.log"
if [[ "$*" == 'plugin list --json' ]]; then cat "$d/list.json"; exit 0; fi
if [[ "$*" == 'plugin install gojo --marketplace gouravb20/gojo --scope user' ]]; then
  mode=$(cat "$d/mode" 2>/dev/null || echo ok)
  if [[ $mode == fail ]]; then
    printf '%s\n' 'Authorization: Bearer sk-ant-api03-SECRETSECRETSECRET' >&2
    exit 1
  fi
  if [[ $mode == stale && ! -e $d/recovered ]]; then
    printf '%s\n' "Cannot add marketplace \"gojo\": its source doesn't match its extraKnownMarketplaces entry in user or managed settings" >&2
    exit 1
  fi
  cp "$d/enabled.json" "$d/list.json"
  printf '%s\n' '{"installed":true}'
  exit 0
fi
if [[ "$*" == 'plugin marketplace list --json' ]]; then
  mp=$(cat "$d/marketplace-path" 2>/dev/null || printf '%s' "$d/deleted-marketplace")
  printf '[{"name":"gojo","source":"directory","path":"%s"}]\n' "$mp"
  exit 0
fi
if [[ "$*" == 'plugin marketplace remove gojo' ]]; then
  : > "$d/recovered"
  printf '%s\n' 'removed'
  exit 0
fi
printf 'unexpected claude invocation: %s\n' "$*" >&2
exit 2
FAKE
chmod +x "$R/fake/claude"
PATH="$R/fake:$PATH"; export PATH
G() { gojo "$@"; }
reset_fake() {
  : > "$FAKE_CLAUDE_DIR/argv.log"; : > "$FAKE_CLAUDE_DIR/env.log"
  printf '%s\n' "${1:-ok}" > "$FAKE_CLAUDE_DIR/mode"
  printf '%s\n' '[]' > "$FAKE_CLAUDE_DIR/list.json"
}
reset_fake
cat > "$FAKE_CLAUDE_DIR/enabled.json" <<'JSON'
[{"id":"gojo@gojo","version":"0.33.0","scope":"user","enabled":true,"installPath":"/fake/gojo"}]
JSON
W="$R/ws"; mkdir -p "$W/.gojo/profiles/p" "$W/.gojo/skills/gojo-workspace"
printf '%s\n' '{"schemaVersion":1,"name":"p","version":"1","features":{},"sync":{"plugins":false,"mcp":false}}' > "$W/.gojo/profiles/p/gojo.json"
printf '%s\n' '{"servers":{}}' > "$W/.gojo/profiles/p/mcp-catalog.json"
printf '%s\n' '{"plugins":[]}' > "$W/.gojo/profiles/p/plugins.json"
printf -- '---\nname: gojo-workspace\ndescription: bundled skill supplied by the plugin\n---\nplugin copy\n' > "$W/.gojo/skills/gojo-workspace/SKILL.md"
cat > "$W/domain.json" <<'DOM'
{"schemaVersion":1,"profile":"p","teamName":"team","repositories":{"root":"repos","submodules":false,"items":[]},"skills":[{"source":"local","path":".gojo/skills"}]}
DOM
git -C "$W" init -qb main
SETTINGS="$W/.claude/settings.local.json"
fresh() { rm -rf "$W/.claude" "$CLAUDE_CONFIG_DIR"; reset_fake; rm -f "$FAKE_CLAUDE_DIR/recovered" "$FAKE_CLAUDE_DIR/marketplace-path"; }

# A normal non-interactive sync keeps the old safe behavior and names the
# explicit consent flag; it does not silently change Claude's installation.
fresh
G sync --workspace "$W" --trust --no-mcp > "$R/sync-hint.log" 2>&1 || { cat "$R/sync-hint.log"; fail 'non-interactive sync failed'; }
! grep -q '^plugin install ' "$FAKE_CLAUDE_DIR/argv.log" && grep -q -- '--install-plugin' "$R/sync-hint.log" && [[ -f $SETTINGS ]] \
  && ok 'non-interactive sync prints the install consent hint and retains standalone hooks' || { cat "$R/sync-hint.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'sync consent hint'; }

# Explicit consent installs the official plugin, then sync deduplicates the
# bundled skill and standalone hooks using the post-install Claude answer.
fresh
G sync --workspace "$W" --trust --no-mcp --install-plugin > "$R/sync-install.log" 2>&1 || { cat "$R/sync-install.log"; fail 'sync --install-plugin failed'; }
grep -qx 'plugin install gojo --marketplace gouravb20/gojo --scope user' "$FAKE_CLAUDE_DIR/argv.log" \
  && [[ ! -e $SETTINGS && ! -e $W/.claude/skills/gojo-workspace/SKILL.md ]] \
  && grep -q 'installed gojo@gojo' "$R/sync-install.log" \
  && ok 'sync --install-plugin installs gojo@gojo and skips duplicate standalone assets' || { cat "$R/sync-install.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'sync plugin install'; }
! grep -q 'plugin marketplace add' "$FAKE_CLAUDE_DIR/argv.log" && ok 'the installer uses Claude plugin install --marketplace, not a separate marketplace mutation' || fail 'unexpected marketplace command'

# A failed install is warned about, redacted and non-fatal: the workspace still
# gets the standalone protections rather than being left unguarded.
fresh; printf '%s\n' fail > "$FAKE_CLAUDE_DIR/mode"
G sync --workspace "$W" --trust --no-mcp --install-plugin > "$R/sync-fail.log" 2>&1 || { cat "$R/sync-fail.log"; fail 'failed plugin install aborted sync'; }
grep -q 'standalone skills and hooks will be used' "$R/sync-fail.log" && [[ -f $SETTINGS ]] \
  && ! grep -q 'SECRETSECRETSECRET' "$R/sync-fail.log" \
  && ok 'an install failure is redacted and falls back to standalone hooks' || { cat "$R/sync-fail.log"; fail 'install failure fallback'; }

fresh
G sync --workspace "$W" --trust --no-mcp --no-plugins --install-plugin > "$R/conflict.log" 2>&1 && fail '--no-plugins and --install-plugin were accepted together'
grep -q -- '--install-plugin cannot be combined with --no-plugins' "$R/conflict.log" && ok 'conflicting plugin flags are rejected before work' || { cat "$R/conflict.log"; fail 'plugin flag conflict'; }
G doctor --install-plugin > "$R/outside.log" 2>&1 && fail '--install-plugin was accepted outside setup/sync'
grep -q -- '--install-plugin is only valid with gojo setup, sync or clone' "$R/outside.log" && ok '--install-plugin is limited to setup, sync and clone' || { cat "$R/outside.log"; fail 'plugin flag scope'; }

# The exact stale-source error from Claude is recoverable only when the old
# local directory is gone. The fake remove marks recovery; the retry succeeds.
fresh; printf '%s\n' stale > "$FAKE_CLAUDE_DIR/mode"
G sync --workspace "$W" --trust --no-mcp --install-plugin > "$R/sync-stale.log" 2>&1 || { cat "$R/sync-stale.log"; fail 'stale marketplace recovery aborted sync'; }
grep -qx 'plugin marketplace remove gojo' "$FAKE_CLAUDE_DIR/argv.log" \
  && [[ $(grep -c '^plugin install gojo ' "$FAKE_CLAUDE_DIR/argv.log") -eq 2 ]] \
  && grep -q 'removed the stale gojo marketplace' "$R/sync-stale.log" \
  && grep -q 'installed gojo@gojo' "$R/sync-stale.log" \
  && ok 'a deleted local gojo marketplace is removed and the GitHub install retried' || { cat "$R/sync-stale.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'stale marketplace recovery'; }

# A live marketplace with a different source is never removed implicitly.
fresh; mkdir -p "$R/live-marketplace"; printf '%s\n' "$R/live-marketplace" > "$FAKE_CLAUDE_DIR/marketplace-path"; printf '%s\n' stale > "$FAKE_CLAUDE_DIR/mode"
G sync --workspace "$W" --trust --no-mcp --install-plugin > "$R/sync-live.log" 2>&1 || { cat "$R/sync-live.log"; fail 'live marketplace fallback aborted sync'; }
! grep -q 'plugin marketplace remove gojo' "$FAKE_CLAUDE_DIR/argv.log" && [[ -f $SETTINGS ]] \
  && ok 'a live or different gojo marketplace is left untouched on source conflict' || { cat "$R/sync-live.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'live marketplace safety'; }

# Setup uses the same installer and does not offer a second set of user hooks
# once the plugin is enabled.
fresh
G setup --workspace "$W" --trust --no-mcp --install-plugin > "$R/setup-install.log" 2>&1 || { cat "$R/setup-install.log"; fail 'setup --install-plugin failed'; }
grep -qx 'plugin install gojo --marketplace gouravb20/gojo --scope user' "$FAKE_CLAUDE_DIR/argv.log" \
  && grep -q 'skipping the separate user-scope hook offer' "$R/setup-install.log" \
  && ok 'setup installs the plugin and avoids duplicate user-scope hooks' || { cat "$R/setup-install.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'setup plugin install'; }

# An interactive sync asks for consent, then follows the same install path.
if command -v expect >/dev/null 2>&1; then
  fresh
  expect -c "set timeout 30; log_file -noappend $R/interactive.log; spawn gojo sync --workspace $W --trust --no-mcp; expect -re {install the gojo Claude Code plugin}; send \"y\r\"; expect eof; catch wait result; exit [lindex \$result 3]" >/dev/null 2>&1 || { cat "$R/interactive.log"; fail 'interactive plugin consent failed'; }
  grep -qx 'plugin install gojo --marketplace gouravb20/gojo --scope user' "$FAKE_CLAUDE_DIR/argv.log" && ok 'interactive sync asks once and installs after yes' || { cat "$R/interactive.log" "$FAKE_CLAUDE_DIR/argv.log"; fail 'interactive install'; }
else
  echo 'skip - interactive plugin consent needs expect(1)'
fi

echo "PASS: $pass plugin-install tests"
