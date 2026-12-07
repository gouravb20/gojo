#!/bin/bash
# The command registry (src/cli-help.mjs) and every help screen it renders:
# the short top-level help, per-command help, help --all, docs/cli.md and bare
# gojo inside a workspace. Checks the registry against the command handlers too.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-help.XXXXXX")
R=$(cd "$R" && pwd -P)
trap 'rm -rf "$R"' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/outside"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home"
export GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
widest() { awk '{ if (length($0) > m) m = length($0) } END { print m + 0 }' "$1"; }

# 1. the short help: under 50 lines and 80 columns, the same from every entry point
cd "$R/outside"
G --help > "$R/top.txt" 2>&1 || { cat "$R/top.txt"; fail 'gojo --help'; }
lines=$(wc -l < "$R/top.txt" | tr -d ' ')
[[ $lines -lt 50 && $(widest "$R/top.txt") -le 80 ]] && ok "top-level help is $lines lines, $(widest "$R/top.txt") columns" || { cat "$R/top.txt"; fail "top-level help is $lines lines, $(widest "$R/top.txt") columns"; }
G help > "$R/top-help.txt" 2>&1 && G -h > "$R/top-h.txt" 2>&1 && G > "$R/top-bare.txt" 2>&1 \
  && cmp -s "$R/top.txt" "$R/top-help.txt" && cmp -s "$R/top.txt" "$R/top-h.txt" && cmp -s "$R/top.txt" "$R/top-bare.txt" \
  && ok 'gojo --help, -h, help and bare gojo outside a workspace print the same short help' || fail 'short help entry points differ'
head -1 "$R/top.txt" | grep -qx 'gojo — the multi-repo workspace for coding agents' \
  && grep -qx "Run 'gojo <command> --help' for options, 'gojo help --all' for everything." "$R/top.txt" \
  && grep -qx 'New here? docs/onboarding.md' "$R/top.txt" && ok 'the header and footer are as specified' || fail 'header or footer'
want_groups=$'Get started\nDaily work\nMCP servers\nAgents\nWorkspace and machine\nExperimental (may change)'
[[ "$(grep -E '^[A-Z]' "$R/top.txt" | grep -vE '^(Usage|Run|New here)')" == "$want_groups" ]] && ok 'the groups appear in order' || { cat "$R/top.txt"; fail 'groups'; }

# 2. plumbing and aliases stay off the short help but are in help --all
awk '/^  [a-z]/ { print $1 }' "$R/top.txt" | tr -d , > "$R/top-words"
for hidden in hook orca repos workspace tasks help; do
  grep -qx -- "$hidden" "$R/top-words" && { cat "$R/top.txt"; fail "top-level help lists '$hidden'"; }
done
for phrase in 'worktree guard' 'context-path' 'mcp import' 'init <url>' '--offline' '--resume' '--strict'; do
  grep -qF -- "$phrase" "$R/top.txt" && { cat "$R/top.txt"; fail "top-level help shows '$phrase'"; }
done
ok 'hook, worktree guard/context-path, mcp import, orca, init <url> and the aliases are not in the short help'
G help --all > "$R/all.txt" 2>&1 || { cat "$R/all.txt"; fail 'help --all'; }
for shown in 'gojo hook session-start' 'gojo worktree guard' 'gojo worktree context-path' 'gojo mcp import' 'gojo orca' 'gojo init <url>' 'Also runs as: gojo repos' 'Also runs as: gojo workspace' 'gojo setup' 'GOJO_WORKSPACE_HOME'; do
  grep -qF -- "$shown" "$R/all.txt" || { cat "$R/all.txt"; fail "help --all lacks '$shown'"; }
done
ok 'help --all lists the plumbing, the aliases and the environment'
grep -Ev '^ +set: ' "$R/all.txt" > "$R/all-fixed.txt" # set: rows echo the user's own paths
[[ $(widest "$R/all-fixed.txt") -le 80 ]] && ok 'help --all fits 80 columns (apart from the paths you set)' || { awk 'length($0) > 80' "$R/all-fixed.txt"; fail 'help --all is wider than 80 columns'; }

# 3. the registry against the handlers, and the rules every entry follows
node --input-type=module - "$B/gojo.mjs" "$B/src/cli-help.mjs" "$R/top.txt" <<'JSEOF' || fail 'registry rules'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [src, mod, topFile] = process.argv.slice(2);
const { COMMANDS, GROUPS, findCommand, commandWords, wrapUsage } = await import(pathToFileURL(mod).href);
const text = fs.readFileSync(src, 'utf8');
// The code each command runs: every command now loads its src/commands/
// module through the registry's load(), so coverage holds by construction.
// A HANDLERS table in gojo.mjs (if any rows remain there) must not go stale.
const hb = text.indexOf('const HANDLERS = {');
const table = hb < 0 ? '' : text.slice(hb, text.indexOf('\n};', hb));
const handled = table ? [...table.matchAll(/(?:^|[\s,{])(?:'([^']+)'|([a-z][\w-]*)):\s/gm)].map((m) => m[1] || m[2]) : [];
const problems = [];
const say = (msg) => problems.push(msg);
for (const h of handled) if (findCommand(h)?.name !== h) say(`HANDLERS row '${h}' is not a registry command name`);
for (const c of COMMANDS) if (!handled.includes(c.name) && typeof c.load !== 'function') say(`registry command '${c.name}' has no handler`);
const words = commandWords();
if (new Set(words).size !== words.length) say('an alias repeats a command name or another alias');
const names = COMMANDS.map((c) => c.name);
if (new Set(names).size !== names.length) say('duplicate registry names');
const EXPERIMENTAL = 'Experimental (may change)';
for (const c of COMMANDS) {
  if (!c.summary) { say(`${c.name}: no summary`); continue; }
  if (c.summary.length >= 70) say(`${c.name}: summary is ${c.summary.length} characters`);
  if (/\.$/.test(c.summary) || /^[A-Z]/.test(c.summary)) say(`${c.name}: summary should be a lower-case phrase without a full stop`);
  if (c.group && !GROUPS.includes(c.group)) say(`${c.name}: unknown group ${c.group}`);
  if (!c.hidden && !c.group) say(`${c.name}: visible but in no group`);
  if (!c.hidden && !c.examples?.length) say(`${c.name}: visible but has no example`);
  if (!c.hidden && !c.usage?.length) say(`${c.name}: visible but has no usage`);
  if (c.experimental && c.group && c.group !== EXPERIMENTAL) say(`${c.name}: experimental but in ${c.group}`);
  if (c.group === EXPERIMENTAL && !c.experimental) say(`${c.name}: in the Experimental group but not marked experimental`);
  if (c.coveredBy && findCommand(c.coveredBy)?.group !== c.group) say(`${c.name}: coveredBy ${c.coveredBy} in another group`);
  for (const ex of c.examples || []) {
    const word = /gojo (\S+)/.exec(ex)?.[1];
    if (!word || !findCommand(word)) say(`${c.name}: example '${ex}' does not run a gojo command`);
  }
}
// experimental commands appear on the short help only under the Experimental heading
const top = fs.readFileSync(topFile, 'utf8').split('\n');
let group = '';
for (const line of top) {
  if (/^[A-Z]/.test(line)) { group = line; continue; }
  const word = /^ {2}(\S+?),?\s/.exec(line)?.[1];
  const entry = word && findCommand(word);
  if (entry?.experimental && group !== EXPERIMENTAL) say(`'${word}' is experimental but listed under ${group}`);
  if (entry && !entry.experimental && group === EXPERIMENTAL) say(`'${word}' is listed under Experimental but is not experimental`);
}
// usage wrapping never breaks inside a bracket and never exceeds the width
for (const line of wrapUsage('gojo worktree create <group> <repo> <task> [--base REF] [--locked-base] [--herdr [--no-focus]] [--json]', 60)) {
  if (line.length > 60 && /\s\[/.test(line.trim())) say(`wrapUsage left a long line: ${line}`);
  if ((line.match(/\[/g) || []).length !== (line.match(/\]/g) || []).length) say(`wrapUsage split a bracket: ${line}`);
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
JSEOF
ok 'every registry command has a handler and every handler is a registry command'
ok 'every entry has a short summary; every visible entry has usage and an example that runs gojo'
ok 'experimental commands appear only in the Experimental group'

# 4. per-command help: usage, details and examples, within 80 columns
node --input-type=module -e "import { COMMANDS } from '$B/src/cli-help.mjs'; console.log(COMMANDS.filter((c) => !c.hidden).map((c) => c.name).join(' '))" > "$R/visible"
for cmd in $(cat "$R/visible"); do
  G "$cmd" --help > "$R/h-$cmd" 2>&1 || { cat "$R/h-$cmd"; fail "$cmd --help exited non-zero"; }
  head -1 "$R/h-$cmd" | grep -q "^gojo $cmd — " && grep -q '^Usage:' "$R/h-$cmd" && grep -q '^Examples:' "$R/h-$cmd" || { cat "$R/h-$cmd"; fail "$cmd --help lacks its title, Usage or Examples"; }
  [[ $(widest "$R/h-$cmd") -le 80 ]] || { cat "$R/h-$cmd"; fail "$cmd --help is wider than 80 columns"; }
  G help "$cmd" | cmp -s - "$R/h-$cmd" || fail "gojo help $cmd differs from gojo $cmd --help"
done
ok "all $(wc -w < "$R/visible" | tr -d ' ') visible commands print title, usage and examples within 80 columns"
G worktree --help | grep -q 'main clones\|Main clones' && G worktree --help | grep -qF 'gojo worktree create shop api 123-add-coupon' \
  && G worktree --help | grep -qF 'cd "$(gojo worktree path shop api 123-add-coupon)"' && ok 'worktree --help carries the specified examples' || fail 'worktree examples'
G worktree --help | grep -q 'worktree guard' && fail 'worktree --help shows the internal guard'
ok 'per-command help leaves internal subcommands to help --all'
G repo update --help > "$R/sub.txt" && grep -q 'gojo repo update' "$R/sub.txt" && ! grep -q 'gojo repo add' "$R/sub.txt" \
  && ok 'gojo repo update --help narrows the usage to that subcommand' || { cat "$R/sub.txt"; fail 'subcommand narrowing'; }
for pair in repos:repo workspace:workspaces tasks:task; do
  [[ "$(G "${pair%%:*}" --help)" == "$(G "${pair##*:}" --help)" ]] || fail "gojo ${pair%%:*} --help differs from ${pair##*:}"
done
ok 'aliases print the help of the command they run'
G task --help | grep -q '^Experimental: options and output may change.$' && ok 'experimental commands say so in their help' || fail 'experimental note'

# 5. help that other code reads
G hook --help | grep -Eq '\bhook session-start\|pre-tool-use\|stop\b' && ok "gojo hook --help still matches doctor's hook probe" || fail 'hook probe line'
G doctor --help | grep -q -- '--offline' && fail 'doctor --help advertises --offline (the TEMPORARY test gates key on its absence)'
ok 'doctor --help does not advertise --offline'
G help nosuch > "$R/unknown.txt" 2>&1; rc=$?
[[ $rc -ne 0 ]] && grep -q "unknown command: nosuch" "$R/unknown.txt" && ok 'gojo help <unknown> fails and says so' || { cat "$R/unknown.txt"; fail 'unknown help'; }
G help worktree list extra > "$R/stray.txt" 2>&1; [[ $? -ne 0 ]] && grep -q "unexpected argument 'extra'" "$R/stray.txt" && ok 'gojo help takes at most a command and a subcommand' || { cat "$R/stray.txt"; fail 'help arity'; }

# 6. docs/cli.md is generated from the registry and current
( cd "$SOURCE" && node tools/cli-docs.mjs --check ) && ok 'docs/cli.md matches the registry (node tools/cli-docs.mjs)' || fail 'docs/cli.md is stale'

# 7. bare gojo inside a workspace: three status lines, then the two everyday groups
mkdir -p "$R/ws"; cd "$R/ws"
G init --no-plugins --no-mcp > "$R/init.log" 2>&1 < /dev/null || { cat "$R/init.log"; fail 'init fixture'; }
mkdir -p sub && cd sub
G > "$R/bare.txt" 2>&1 || { cat "$R/bare.txt"; fail 'bare gojo in a workspace'; }
head -1 "$R/bare.txt" | grep -q "^Workspace  ws  $R/ws$" && sed -n 2p "$R/bare.txt" | grep -q '^Branch ' && sed -n 3p "$R/bare.txt" | grep -q '^Repos      0 declared, 0 cloned' \
  && ok 'bare gojo in a workspace starts with its name, branch and repositories' || { cat "$R/bare.txt"; fail 'bare summary'; }
grep -qx 'Get started' "$R/bare.txt" && grep -qx 'Daily work' "$R/bare.txt" && ! grep -q 'MCP servers\|Experimental' "$R/bare.txt" \
  && tail -n +2 "$R/bare.txt" > "$R/bare-rest.txt" && [[ $(wc -l < "$R/bare.txt") -lt 25 && $(widest "$R/bare-rest.txt") -le 80 ]] \
  && ok 'then only the Get started and Daily work groups' || { cat "$R/bare.txt"; fail 'bare groups'; }
G --help | cmp -s - "$R/top.txt" && ok 'gojo --help inside a workspace is still the full short help' || fail 'help in a workspace'

# 6. a flag that takes a value fails without one instead of using an empty string
for flag in --branch --origin --ref --base --git-ssh --profile --group --task --scope --from --path --wiki --artifacts --message --workspace --team --user --env-from; do
  G sync "$flag" > "$R/novalue.txt" 2>&1 && { cat "$R/novalue.txt"; fail "$flag without a value was accepted"; }
  grep -q -- "needs a value" "$R/novalue.txt" || { cat "$R/novalue.txt"; fail "$flag without a value gave no 'needs a value' error"; }
done
ok 'value flags reject a missing value'
G sync --team --yes > "$R/novalue.txt" 2>&1; grep -q -- '--team needs a value' "$R/novalue.txt" && ok 'a flag-looking value is not taken for --team' || { cat "$R/novalue.txt"; fail '--team swallowed the next flag'; }

echo "PASS: $pass help tests"
