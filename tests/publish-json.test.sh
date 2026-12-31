#!/bin/bash
# The CLI stdout boundary is part of the publish contract, not just the plan schema.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-publish-json.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-publish-json.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R"/{home,missing}
# A private bundle copy: the CLI reads a .env next to gojo.mjs, so running it
# from a checkout that has one (GOJO_PROFILE and the like) would change results.
B=$R/bundle
mkdir -p "$B"
(cd "$SOURCE" && cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/" && cp -R profiles mcp skills src "$B/")
export HOME="$R/home" GOJO_CONFIG_HOME="$R/config" GOJO_STATE_DIR="$R/state"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$HOME/.claude" GOJO_WORKSPACE_HOME="$R/workspaces"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=0
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_STRICT GOJO_GIT_SSH AGENT_WORKSPACE_GIT_SSH
cd "$R"
G() { node "$B/gojo.mjs" "$@"; }
fail() { printf 'not ok - %s\n' "$*" >&2; exit 1; }

WS="$GOJO_WORKSPACE_HOME/base/project"
ORIGIN="file://$R/origin.git"
G new project --team acme --user alice --yes --no-mcp --no-plugins >"$R/new.log" 2>&1 || { cat "$R/new.log"; fail 'workspace fixture'; }
git init -q --bare "$R/origin.git"
git init -q --bare "$R/other.git"

out="$R/stdout"
err="$R/stderr"
publish() { G publish --workspace "$WS" "$@" >"$out" 2>"$err"; }
expect_json() {
  node --input-type=module - "$out" "$1" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [, , file, mode] = process.argv;
const text = fs.readFileSync(file, 'utf8');
const doc = JSON.parse(text);
assert.equal(text, `${JSON.stringify(doc, null, 2)}\n`, 'stdout has one pretty-printed JSON value and one final newline');
assert.equal(doc.ok, !['blocked', 'failed-apply', 'failed-push', 'partial-push'].includes(mode));
if (mode === 'plan' || mode === 'blocked') {
  assert.ok(Array.isArray(doc.plannedSteps));
  assert.ok(Array.isArray(doc.warnings));
  assert.ok(!Object.hasOwn(doc, 'mode'));
  if (mode === 'blocked') assert.ok(doc.blocking.some((s) => s.includes('origin already points at a different URL')));
} else {
  assert.equal(doc.mode, mode.split('-').at(-1), JSON.stringify(doc.blocking || doc));
  if (mode.startsWith('failed-')) {
    assert.equal(doc.committed, false);
    assert.equal(doc.commit, null);
    assert.equal(doc.sha, null);
  } else {
    assert.match(doc.commit, /^[a-f0-9]{40,64}$/);
    assert.equal(doc.sha, doc.commit);
    assert.equal(typeof doc.committed, 'boolean');
  }
  assert.equal(doc.pushed, mode === 'push');
  if (!doc.ok) assert.match(doc.error, /git (?:commit|push) failed/);
  if (mode === 'partial-push') assert.equal(doc.committed, true);
}
JS
  # Exercise an independent parser when available without adding a jq dependency to gojo.
  if command -v jq >/dev/null 2>&1; then jq -se 'length == 1 and (.[0] | type == "object")' "$out" >/dev/null; fi
}
expect_rc_1() {
  local rc=0
  "$@" || rc=$?
  [[ $rc == 1 ]] || { cat "$out" "$err"; fail "expected exit 1, got $rc"; }
}

before=$(git -C "$WS" status --porcelain=v1 --untracked-files=all)
publish --json --origin "$ORIGIN"
expect_json plan
grep -Fq 'dry run: nothing was changed' "$err"
grep -Fq 'warning: origin is a local path/URL' "$err"
[[ $(git -C "$WS" status --porcelain=v1 --untracked-files=all) == "$before" ]]
[[ -z $(git -C "$WS" remote) ]]
! git -C "$WS" rev-parse --verify --quiet HEAD >/dev/null || fail 'dry run created a commit'
echo 'ok - dry run emits one JSON plan, sends trailer and warning to stderr, and changes nothing'
publish --origin "$ORIGIN"
grep -Fq 'dry run: nothing was changed' "$out"
! grep -Fq 'dry run: nothing was changed' "$err" || fail 'human dry-run trailer moved'
echo 'ok - human dry-run trailer stays on stdout'

publish --json --origin "$ORIGIN" --apply
expect_json apply
[[ $(git -C "$WS" rev-list --count HEAD) == 1 ]]
[[ $(git -C "$WS" remote get-url origin) == "$ORIGIN" ]]
echo 'ok - apply emits one result and writes exactly one local commit'
publish --json --push --branch shared
expect_json push
[[ $(git -C "$R/origin.git" rev-parse refs/heads/shared) == "$(git -C "$WS" rev-parse HEAD)" ]]
echo 'ok - push emits one result and sends HEAD to the local bare remote'

for mode in --apply --push ''; do
  if [[ -n $mode ]]; then
    expect_rc_1 publish --json --origin "file://$R/other.git" "$mode"
  else
    expect_rc_1 publish --json --origin "file://$R/other.git"
  fi
  expect_json blocked
  grep -Fq 'error: origin already points at a different URL' "$err"
done
echo 'ok - blocked dry run, apply and push each emit exactly one ok:false plan'

rc=0
G publish --workspace "$R/missing" --json >"$out" 2>"$err" || rc=$?
[[ $rc == 1 && ! -s $out ]]
grep -Fq 'error: no domain.json' "$err"
echo 'ok - fatal pre-plan error leaves stdout empty'

# A failed push without a new commit must not present the previous HEAD as newly committed.
previous=$(git -C "$WS" rev-parse HEAD)
expect_rc_1 publish --json --push --origin "file://$R/no-remote.git" --force-origin --branch shared
expect_json failed-push
grep -Fq 'error: git push failed' "$err"
[[ $(git -C "$WS" rev-parse HEAD) == "$previous" ]]
echo 'ok - failed push with no new commit reports null commit'
git -C "$WS" remote set-url origin "$ORIGIN"

# Reject the commit first, with only a local hook, to exercise a pre-commit apply error.
printf '# Publish result test\n' > "$WS/README.md"
cat > "$WS/.git/hooks/pre-commit" <<'SH'
#!/bin/sh
exit 1
SH
chmod +x "$WS/.git/hooks/pre-commit"
expect_rc_1 publish --json --apply
expect_json failed-apply
grep -Fq 'error: git commit failed' "$err"
[[ $(git -C "$WS" rev-parse HEAD) == "$previous" ]]
echo 'ok - apply failure before creating a commit emits one result with null commit'
rm "$WS/.git/hooks/pre-commit"
# The failed commit leaves its staged files; unstage only the fixture README.
git -C "$WS" restore --staged -- README.md

# The bare remote now rejects after the local commit. Its synthetic diagnostic URL
# must be masked in both streams and must never be contacted.
cat > "$R/origin.git/hooks/pre-receive" <<'SH'
#!/bin/sh
echo "rejected; diagnostic: https://test:dummy-do-not-print@example.invalid/acme" >&2
exit 1
SH
chmod +x "$R/origin.git/hooks/pre-receive"
expect_rc_1 publish --json --push --branch shared
expect_json partial-push
grep -Fq 'error: git push failed' "$err"
grep -Fq '***:***@example.invalid/acme' "$out"
! grep -Fq 'dummy-do-not-print' "$out" "$err" || fail 'unmasked push error'
head=$(git -C "$WS" rev-parse HEAD)
[[ $head != "$previous" && $(git -C "$WS" rev-parse HEAD^) == "$previous" ]]
node -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (p.commit !== process.argv[2]) process.exit(1)' "$out" "$head"
[[ $(git -C "$R/origin.git" rev-parse refs/heads/shared) == "$previous" ]]
echo 'ok - rejected push emits one redacted partial result and preserves the remote ref'
