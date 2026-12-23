#!/bin/bash
# scripts/provider-smoke.sh end to end against stateful gh/az fakes that honor
# --state all / --status all like the real CLIs. The suite also proves the smoke
# catches the 0.31.0 bug: a lookup that loses closed/abandoned PRs fails it.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
mkdir -p "$B" "$R/bin" "$R/home" "$R/tmp"
cp "$SOURCE"/{gojo.mjs,package.json,domain.example.json,domain.schema.json,domain.lock.schema.json,.env.example} "$B/"
cp -R "$SOURCE"/{src,profiles,mcp,skills} "$B/"
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$B" > "$R/bin/gojo"
cp "$SOURCE/tests/fixtures/fake_provider.py" "$R/bin/gh"; cp "$SOURCE/tests/fixtures/fake_provider.py" "$R/bin/az"
chmod +x "$R/bin/gojo" "$R/bin/gh" "$R/bin/az"
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }

git init -q -b main "$R/seed"
git -C "$R/seed" -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m init
git clone -q --bare "$R/seed" "$R/sandbox.git"

# smoke PROVIDER URL RUN [extra env...]: run the script with HOME, git and the
# provider tools all sandboxed; the provider URL is rewritten to the local bare repo.
smoke() {
  local provider=$1 url=$2 run=$3; shift 3
  rm -f "$R/db.json"
  env -i PATH="$R/bin:$PATH" HOME="$R/home" TMPDIR="$R/tmp" \
    FAKE_PROVIDER_DB="$R/db.json" FAKE_PROVIDER_LOG="$R/$run.calls" FAKE_BARE="$R/sandbox.git" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_COUNT=2 \
    GIT_CONFIG_KEY_0="url.file://$R/sandbox.git.insteadOf" GIT_CONFIG_VALUE_0="$url" \
    GIT_CONFIG_KEY_1=protocol.file.allow GIT_CONFIG_VALUE_1=always \
    GOJO_SMOKE_CONFIRM=mutate-sandbox GOJO_SMOKE_PROVIDER="$provider" GOJO_SMOKE_REPO="$url" GOJO_SMOKE_RUN_ID="$run" \
    "$@" bash "$SOURCE/scripts/provider-smoke.sh" > "$R/$run.out" 2>&1
}
pr_state() { python3 -I -c 'import json,sys; print(" ".join(p["state"]+(":draft" if p["draft"] else "") for p in json.load(open(sys.argv[1]))["prs"]))' "$R/db.json"; }
remote_has() { git --git-dir "$R/sandbox.git" rev-parse --verify -q "refs/heads/$1" >/dev/null; }

GH_URL=https://github.com/example/sandbox.git
smoke github "$GH_URL" gh1 || { cat "$R/gh1.out"; fail 'GitHub smoke against honest fakes'; }
grep -q 'provider-smoke: PASS (github, run gh1)' "$R/gh1.out" || fail 'GitHub smoke did not report PASS'
[[ $(pr_state) == closed:draft ]] || fail "GitHub fake ended with PRs: $(pr_state)"
grep -q '"pr", "create".*"--draft"' "$R/gh1.calls" || fail 'GitHub PR was not created as a draft'
[[ $(grep -c '"pr", "create"' "$R/gh1.calls") == 1 ]] || fail 'GitHub smoke created more than one PR'
grep '"pr", "list"' "$R/gh1.calls" | grep -qv '"--state", "all"' && fail 'a GitHub PR lookup omitted --state all'
remote_has SMOKE-gh1 && fail 'GitHub smoke left its branch on the remote'
ok 'GitHub: one draft PR, resumable no-op, close, planner still sees the closed PR, branch removed'

ADO_URL=https://dev.azure.com/example/smoke/_git/sandbox
smoke azure-devops "$ADO_URL" ado1 || { cat "$R/ado1.out"; fail 'Azure DevOps smoke against honest fakes'; }
grep -q 'provider-smoke: PASS (azure-devops, run ado1)' "$R/ado1.out" || fail 'ADO smoke did not report PASS'
[[ $(pr_state) == closed:draft ]] || fail "ADO fake ended with PRs: $(pr_state)"
grep -q '"repos", "pr", "create".*"--draft", "true"' "$R/ado1.calls" || fail 'ADO PR was not created as a draft'
grep '"repos", "pr", "list"' "$R/ado1.calls" | grep -qv '"--status", "all"' && fail 'an ADO PR lookup omitted --status all'
python3 -I - "$R/ado1.calls" <<'PY' || fail 'ADO org/project flags do not match the verb-specific az contract'
import json, sys
calls = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
prs = [call for call in calls if call[:3] == ['az', 'repos', 'pr']]
assert prs, 'no ADO PR calls were logged'
for call in prs:
    verb = call[3]
    assert '--org' in call, f'{verb} omitted mandatory --org'
    if verb in ('list', 'create'):
        assert '--project' in call, f'{verb} omitted --project'
    elif verb in ('show', 'update'):
        assert '--id' in call, f'{verb} omitted --id'
        assert '--project' not in call, f'{verb} used forbidden --project'
    else:
        raise AssertionError(f'unexpected ADO PR verb {verb}')
assert any(call[3] == 'show' for call in prs), 'existing-PR show was not exercised'
PY
remote_has SMOKE-ado1 && fail 'ADO smoke left its branch on the remote'
ok 'Azure DevOps: one draft PR, resumable no-op, abandon, planner still sees the abandoned PR, branch removed'

# Regression proof: a provider lookup that drops terminal PRs must fail the smoke.
for provider in github azure-devops; do
  url=$GH_URL; [[ $provider == azure-devops ]] && url=$ADO_URL
  smoke "$provider" "$url" "drop-$provider" FAKE_DROP_ALL=1 && { cat "$R/drop-$provider.out"; fail "$provider smoke passed although terminal PRs were invisible"; }
  grep -q 'planner lost the closed/abandoned pull request' "$R/drop-$provider.out" || { cat "$R/drop-$provider.out"; fail "$provider smoke failed for the wrong reason"; }
  [[ $(pr_state) == closed:draft ]] || fail "$provider: a failed smoke left an open PR behind ($(pr_state))"
done
ok 'a lookup that misses closed/abandoned PRs fails the smoke, and a failed run still closes its PR'

echo "PASS: $pass provider-smoke tests"
