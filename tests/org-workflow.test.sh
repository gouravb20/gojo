#!/bin/bash
# The whole way through with two people on two machines: clone a team workspace
# of an organization, write docs about a product repository, send them as a pull
# request, publish output to the shared artifacts, and see both on the other
# machine. Everything is local: bare Git remotes, a sandbox HOME per machine and
# a fake gh.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(cd "$R" && pwd -P)" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # real path: gojo prints real paths here
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT # KEEP=1 for debugging
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE R
export GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GOJO_TITLE_LOOKUP=0 FAKE="$R/fake"
unset GOJO_WORKSPACE GOJO_PROFILE GOJO_TRUST GOJO_DOCS_DIR GH_TOKEN GITHUB_TOKEN GIT_DIR GIT_WORK_TREE CLAUDE_PLUGIN_ROOT CLAUDE_PROJECT_DIR
mkdir -p "$R/bin" "$FAKE" "$R/remote" "$R/cwd"

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; [[ -z ${2:-} ]] || cat "$2" >&2; exit 1; }

# --- fakes -------------------------------------------------------------------
printf '#!/bin/sh\necho "[]"\n' > "$R/bin/claude"
cat > "$R/gh.mjs" <<'JS'
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const file = `${process.env.FAKE}/gh.json`;
const prs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const flag = (name) => args[args.indexOf(name) + 1];
const out = (v) => { process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`); process.exit(0); };
const tip = (branch) => spawnSync('git', ['ls-remote', `${process.env.R}/remote/shop.git`, `refs/heads/${branch}`], { encoding: 'utf8' }).stdout.split('\t')[0];
if (args[0] === '--version') out('fake 1');
if (args[1] === 'list') out(prs.filter((p) => p.headRefName === flag('--head')).map((p) => ({ ...p, headRefOid: p.state === 'OPEN' ? tip(p.headRefName) : p.headRefOid, headRepository: { name: 'shop-space' }, headRepositoryOwner: { login: 'acme' } })));
if (args[1] === 'create') {
  prs.push({ number: prs.length + 1, url: `https://github.com/acme/shop-space/pull/${prs.length + 1}`, state: 'OPEN', headRefName: flag('--head'), baseRefName: flag('--base'), title: flag('--title'), body: flag('--body'), isDraft: false, createdAt: '2026-02-01T00:00:00Z', mergedAt: null });
  fs.writeFileSync(file, JSON.stringify(prs)); out(prs.at(-1).url);
}
if (args[1] === 'view') out({ body: prs.find((p) => p.url === args[2])?.body || '' });
if (args[1] === 'edit') out(args[2]);
process.stderr.write(`unsupported gh ${args.join(' ')}\n`); process.exit(2);
JS
printf '#!/bin/sh\nexec node "%s/gh.mjs" "$@"\n' "$R" > "$R/bin/gh"
chmod +x "$R/bin/"*; export PATH="$R/bin:$PATH"

# on <person> <command...>: run on that person's machine.
on() {
  local m=$R/$1; shift
  HOME=$m/home GOJO_STATE_DIR=$m/state GOJO_SECRETS_FILE=$m/home/secrets.json CLAUDE_CONFIG_DIR=$m/home/.claude CODEX_HOME=$m/home/.codex \
    GOJO_WORKSPACE_HOME=$m/home/gojo GOJO_CONFIG_HOME=$m/home/.config/gojo GIT_CONFIG_GLOBAL=$m/home/.gitconfig "$@"
}
G() { local m=$1; shift; on "$m" node "$SOURCE/gojo.mjs" "$@" < /dev/null; }
for m in ann ben; do
  mkdir -p "$R/$m/home/gojo"
  on "$m" git config --global user.name "$m"; on "$m" git config --global user.email "$m@example.invalid"
  on "$m" git config --global "url.file://$R/remote/.insteadOf" https://github.com/acme/
done
# hook <person> <cwd> <tool> <input json>: the decision of the guard and its reason.
hook() {
  node -e 'const [cwd,tool,input]=process.argv.slice(1);process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",session_id:"s",cwd,tool_name:tool,tool_input:JSON.parse(input)}))' "$2" "$3" "$4" > "$R/hook.in"
  (cd "$2" && on "$1" node "$SOURCE/gojo.mjs" hook pre-tool-use < "$R/hook.in") > "$R/hook.out" 2> "$R/hook.err" || return 1
  node -e 'const t=require("fs").readFileSync(process.argv[1],"utf8").trim();const o=t?JSON.parse(t).hookSpecificOutput:null;console.log((o?.permissionDecision||"none")+" "+(o?.permissionDecisionReason||""))' "$R/hook.out"
}

# --- the team's repositories -------------------------------------------------
seed() { on ann git -C "$1" init -qb "${3:-main}" && on ann git -C "$1" add -A && on ann git -C "$1" commit -qm start && git clone -q --bare "$1" "$R/remote/$2.git"; git -C "$R/remote/$2.git" config uploadpack.allowFilter true; git -C "$R/remote/$2.git" config uploadpack.allowAnySHA1InWant true; }
mkdir -p "$R/s/api/src"; echo '# api' > "$R/s/api/README.md"; echo 1 > "$R/s/api/src/a.js"; seed "$R/s/api" api
git init -q --bare "$R/remote/artifacts.git"; git -C "$R/remote/artifacts.git" config uploadpack.allowFilter true
W=$R/s/shop; mkdir -p "$W/.gojo/profile" "$W/context"
echo '# Shop' > "$W/context/README.md"
printf '/.claude/\n/.codex/\n/repos/\n/.worktrees/\n/artifacts\n/.gojo/state/\n' > "$W/.gitignore"
cat > "$W/.gojo/profile/gojo.json" <<'JSON'
{ "schemaVersion": 1, "name": "team", "organization": "acme", "artifacts": { "repo": "https://github.com/acme/artifacts.git", "ref": "main" }, "features": {}, "sync": { "plugins": false, "mcp": false } }
JSON
cat > "$W/domain.json" <<'JSON'
{ "schemaVersion": 1, "teamName": "shop", "profile": { "name": "team", "source": "workspace", "path": ".gojo/profile" }, "context": { "source": "context" },
  "repositories": { "root": "repos", "submodules": false, "items": [{ "path": "repos/shop/api", "repo": "https://github.com/acme/api.git", "ref": "main" }] }, "mcp": { "enabled": false, "servers": [] } }
JSON
seed "$W" shop-space shop;  ln -s shop-space.git "$R/remote/shop.git"

# 1. Clone ---------------------------------------------------------------------
cd "$R/cwd" || exit 1
WA=$R/ann/home/gojo/acme/shop; WB=$R/ben/home/gojo/acme/shop
clone() { G "$1" clone https://github.com/acme/shop-space.git --team shop --trust --no-plugins --no-mcp > "$R/clone.$1" 2>&1; }
clone ann || fail 'ann clones' "$R/clone.ann"
# The first sync writes the files a team commits once.
on ann git -C "$WA" add -A && on ann git -C "$WA" commit -qm 'set up' && on ann git -C "$WA" push -q origin HEAD:shop > "$R/push" 2>&1 || fail 'share the first sync' "$R/push"
clone ben || fail 'ben clones' "$R/clone.ben"
[[ -f $WA/domain.json && -f $WB/domain.json && -f $WA/repos/shop/api/README.md ]] && ok 'both clone to <gojo home>/acme/shop with the product repository' || fail 'clone layout' "$R/clone.ann"
[[ -L $WA/artifacts && $(cd "$WA/artifacts" && pwd -P) == "$R/ann/home/gojo/acme/artifacts/shop" ]] && ok 'artifacts/ is a link to the folder of this workspace in the shared clone' || { ls -la "$WA" "$R/ann/home/gojo/acme"; fail 'artifacts link' "$R/clone.ann"; }
[[ -z $(git -C "$WB" status --porcelain) ]] && ok 'the second person has nothing to commit after the clone' || { git -C "$WB" status --porcelain; git -C "$WB" diff | head -40; fail 'clone changed files'; }

# 2. Docs ----------------------------------------------------------------------
(cd "$WA" && G ann docs shop/api) > "$R/docs" 2>&1 || fail 'gojo docs' "$R/docs"
T=$WA/.worktrees/_workspace/docs-shop-api; API=$WA/repos/shop/api
answer=$(hook ann "$API" Write "{\"file_path\":\"$API/docs/ARCHITECTURE.md\",\"content\":\"# A\"}") || fail 'hook' "$R/hook.err"
[[ $answer == "deny "*"$T/context/repos/shop/api/ARCHITECTURE.md instead"* ]] && ok 'a doc written in the code folder is sent to the docs folder' || { echo "$answer"; fail redirect; }
[[ $(hook ann "$API" Write "{\"file_path\":\"$T/context/repos/shop/api/ARCHITECTURE.md\",\"content\":\"# A\"}") == none* ]] && ok 'where the guard lets it through' || fail 'docs folder write'
printf '# How the API works\n' > "$T/context/repos/shop/api/ARCHITECTURE.md"
(cd "$WA" && G ann docs finish shop/api) > "$R/plan" 2>&1 && grep -q 'ARCHITECTURE.md' "$R/plan" && ok 'the finish plan names the file' || fail plan "$R/plan"
[[ ! -e $FAKE/gh.json ]] && ! git -C "$R/remote/shop.git" rev-parse -q --verify docs-shop-api > /dev/null && ok 'and sends nothing' || fail 'plan sent something'
(cd "$WA" && G ann docs finish shop/api --apply) > "$R/apply" 2>&1 || fail apply "$R/apply"
[[ $(git -C "$R/remote/shop.git" diff --name-only shop docs-shop-api | grep -vc '^context/') == 0 ]] && git -C "$R/remote/shop.git" cat-file -e docs-shop-api:context/repos/shop/api/ARCHITECTURE.md && grep -q '"baseRefName":"shop"' "$FAKE/gh.json" && ok 'apply pushes docs only and opens a pull request against the team branch' || fail 'pull request' "$R/apply"
[[ -z $(git -C "$API" status --porcelain) && $(git -C "$R/remote/api.git" for-each-ref | wc -l | tr -d ' ') == 1 ]] && ok 'the product repository is untouched here and on its remote' || fail 'product repository touched'

# 3. Merge, clean up, and the other machine ------------------------------------
git clone -q "$R/remote/shop.git" "$R/merge" && on ann git -C "$R/merge" merge -q --squash origin/docs-shop-api > /dev/null && on ann git -C "$R/merge" commit -qm docs && git -C "$R/merge" push -q origin shop || fail merge
node -e 'const fs=require("fs"),f=process.argv[1],a=JSON.parse(fs.readFileSync(f));Object.assign(a[0],{state:"MERGED",mergedAt:"2026-02-02T00:00:00Z",headRefOid:process.argv[2]});fs.writeFileSync(f,JSON.stringify(a))' "$FAKE/gh.json" "$(git -C "$R/remote/shop.git" rev-parse docs-shop-api)"
git -C "$R/remote/shop.git" branch -qD docs-shop-api
(cd "$WA" && G ann docs finish shop/api --cleanup) > "$R/cleanup" 2>&1 && [[ ! -e $T ]] && ok 'cleanup removes the session after the merge' || fail cleanup "$R/cleanup"
on ben git -C "$WB" pull -q --ff-only origin shop > "$R/pull" 2>&1 && [[ -f $WB/context/repos/shop/api/ARCHITECTURE.md ]] && ok 'the other person has the docs after a pull' || fail 'pull' "$R/pull"

# 4. Shared artifacts ----------------------------------------------------------
(cd "$WA" && G ann trust --show) > "$R/show" 2>&1 && grep -q '^artifacts repository (content, never run; not part of trust): https://github.com/acme/artifacts.git @ main, folder shop/$' "$R/show" \
  && (cd "$WA" && G ann trust --show --json) > "$R/show.json" 2> /dev/null && node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j.status==="trusted"&&j.artifacts.folder==="shop"&&j.artifacts.ref==="main"?0:1)' "$R/show.json" \
  && ok 'the trust summary names the shared repository for information' || fail 'trust summary' "$R/show"
[[ $(hook ann "$WA" Write "{\"file_path\":\"$WA/artifacts/reports/week.html\",\"content\":\"x\"}") == none* ]] && ok 'an agent may write in artifacts/' || fail 'artifacts write'
[[ $(hook ann "$WA" Bash "{\"command\":\"git -C $R/ann/home/gojo/acme/artifacts commit -am x\"}") == deny* ]] && ok 'but may not commit in the shared clone' || fail 'artifacts commit'
mkdir -p "$WA/artifacts/reports"; echo '<h1>Week</h1>' > "$WA/artifacts/reports/week.html"
(cd "$WA" && G ann artifacts publish -y) > "$R/publish" 2>&1 || fail publish "$R/publish"
[[ $(git -C "$R/remote/artifacts.git" show main:shop/reports/week.html) == '<h1>Week</h1>' ]] && ok 'publish puts the report in the folder of the workspace' || fail 'published file' "$R/publish"
(cd "$WB" && G ben sync --no-plugins --no-mcp --update-lock) > "$R/sync" 2>&1 || fail 'sync' "$R/sync"
[[ -f $WB/artifacts/reports/week.html ]] && ok 'sync brings it to the other machine' || fail 'shared report' "$R/sync"
(cd "$WB" && G ben context) > "$R/layers" 2>&1 && grep -q "$WB/artifacts.*(1 file)" "$R/layers" && ok 'gojo context counts the files behind the link' || fail 'context layers' "$R/layers"

# 5. Everything still healthy --------------------------------------------------
(cd "$WA" && G ann status) > "$R/status" 2>&1 && (cd "$WB" && G ben context check) > "$R/check" 2>&1 && ok 'status and context check pass at the end' || { cat "$R/status"; fail 'final checks' "$R/check"; }
echo "$pass checks passed"
