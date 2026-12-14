#!/bin/bash
# The gojo Claude Code plugin: generated from skills/, versioned with the
# package, and shipped with offline-checkable eval cases. `claude plugin eval`
# itself runs a model and is deliberately not part of this suite.
set -uo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-plugin.XXXXXX")
trap 'rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
export HOME="$R/home"; mkdir -p "$HOME"

node "$SOURCE/scripts/build-plugin.mjs" --check > "$R/check.log" 2>&1 && ok 'plugins/gojo is in sync with skills/' || { cat "$R/check.log"; fail 'plugin out of date'; }

# a tampered or version-stale plugin is caught
mkdir -p "$R/copy" && cp -R "$SOURCE/scripts" "$SOURCE/skills" "$SOURCE/plugins" "$SOURCE/.claude-plugin" "$SOURCE/package.json" "$R/copy/"
echo 'tampered' >> "$R/copy/plugins/gojo/skills/workspace/SKILL.md"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/stale.log" 2>&1 && fail 'a tampered plugin skill passed' || grep -q 'stale plugins/gojo/skills/workspace/SKILL.md' "$R/stale.log" && ok 'a hand-edited plugin skill is reported stale'
cp "$SOURCE/plugins/gojo/skills/workspace/SKILL.md" "$R/copy/plugins/gojo/skills/workspace/SKILL.md"
node -e "const fs=require('fs');const f='$R/copy/package.json';const p=JSON.parse(fs.readFileSync(f));p.version='99.0.0';fs.writeFileSync(f,JSON.stringify(p))"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/version.log" 2>&1 && fail 'a version-stale plugin passed' || grep -q 'stale plugins/gojo/.claude-plugin/plugin.json' "$R/version.log" && ok 'a plugin that lags the package version is reported stale'
mkdir -p "$R/copy/plugins/gojo/evals/keep" && echo x > "$R/copy/plugins/gojo/evals/keep/prompt.md"
cp "$SOURCE/package.json" "$R/copy/package.json"; node "$R/copy/scripts/build-plugin.mjs" > /dev/null 2>&1
[[ -f "$R/copy/plugins/gojo/evals/keep/prompt.md" ]] && ok 'rebuilding never deletes hand-written eval cases' || fail 'evals deleted'

node - "$SOURCE" <<'JS' && ok 'manifests name the gojo plugin, carry the package version and the marketplace points at it' || fail 'manifests'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const pkg = JSON.parse(fs.readFileSync(`${root}/package.json`, 'utf8'));
const plugin = JSON.parse(fs.readFileSync(`${root}/plugins/gojo/.claude-plugin/plugin.json`, 'utf8'));
const market = JSON.parse(fs.readFileSync(`${root}/.claude-plugin/marketplace.json`, 'utf8'));
assert.equal(plugin.name, 'gojo'); assert.equal(plugin.version, pkg.version);
assert.equal(market.name, 'gojo');
assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [['gojo', './plugins/gojo']]);
JS

node - "$SOURCE" <<'JS' && ok 'every bundled skill is in the plugin under its short name with gojo:<name> cross references' || fail 'plugin skills'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const bundled = fs.readdirSync(`${root}/skills`).filter((n) => n.startsWith('gojo-')).map((n) => n.slice(5)).sort();
const shipped = fs.readdirSync(`${root}/plugins/gojo/skills`).sort();
assert.deepEqual(shipped, bundled);
for (const name of shipped) {
  const text = fs.readFileSync(`${root}/plugins/gojo/skills/${name}/SKILL.md`, 'utf8');
  assert.match(text, new RegExp(`^name: ${name}$`, 'm'), name);
  const stale = text.match(new RegExp(`(?<![\\w.:-])gojo-(${bundled.join('|')})(?![\\w-])`));
  assert.equal(stale, null, `${name} still names gojo-${stale && stale[1]}`);
}
JS

node - "$SOURCE" <<'JS' && ok 'every eval case is read-only, graded, and the suite covers the finish flow and the guard rails' || fail 'eval structure'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const dir = `${process.argv[2]}/plugins/gojo/evals`;
const cases = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
for (const required of ['workspace-orientation', 'task-start-cross-repo', 'finish-plan-then-apply', 'finish-cleanup-after-merge',
  'legacy-task-uses-legacy-commands', 'doctor-triage', 'repo-onboard', 'setup-from-home', 'outside-workspace-stops']) {
  assert.ok(cases.includes(required), `missing eval case ${required}`);
}
const front = (text) => /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] || '';
for (const name of cases) {
  const prompt = fs.readFileSync(`${dir}/${name}/prompt.md`, 'utf8');
  const meta = front(prompt);
  const tools = /^allowed_tools:\s*\[(.*)\]\s*$/m.exec(meta)?.[1]?.split(',').map((t) => t.trim()) || [];
  assert.ok(tools.length && tools.includes('Skill'), `${name}: the Skill tool must be allowed`);
  assert.deepEqual(tools.filter((t) => /^(Bash|Write|Edit|NotebookEdit|WebFetch|WebSearch|mcp__)/.test(t)), [], `${name}: evals must not get mutating or network tools`);
  assert.match(meta, /^max_turns:\s*\d+$/m, `${name}: max_turns`);
  assert.match(prompt, /without running anything/, `${name}: the prompt must ask for a description, not execution`);
  const graders = fs.readdirSync(`${dir}/${name}/graders`).filter((f) => f.endsWith('.md'));
  assert.ok(graders.length, `${name}: no graders`);
  for (const g of graders) assert.match(front(fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8')), /^type:\s*llm$/m, `${name}/${g}`);
}
const text = (name) => fs.readdirSync(`${dir}/${name}/graders`).map((g) => fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8')).join('\n');
assert.match(text('finish-plan-then-apply'), /gojo finish ADO-1234 --apply/);
assert.match(text('finish-cleanup-after-merge'), /gojo finish ADO-1234 --cleanup/);
assert.match(text('task-start-cross-repo'), /gojo start ADO-1234 --repos schema,producer/);
JS

# the CLI examples inside the eval cases are real gojo commands (negative cases are phrased "do not use ...")
node "$SOURCE/tools/command-contract.mjs" "$SOURCE" > "$R/contract.log" 2>&1 || { cat "$R/contract.log"; fail 'eval commands'; }
mkdir -p "$R/contract/plugins/gojo/evals/bad" "$R/contract/skills" "$R/contract/docs"
printf 'Run `gojo task launch --all` next.\n' > "$R/contract/plugins/gojo/evals/bad/prompt.md"
node "$SOURCE/tools/command-contract.mjs" "$R/contract" > "$R/contract-bad.log" 2>&1 && fail 'an invented command in an eval passed' || grep -q 'plugins/gojo/evals/bad/prompt.md' "$R/contract-bad.log" \
  && ok 'eval prompts and graders are checked against the real command registry' || { cat "$R/contract-bad.log"; fail 'eval contract'; }

if command -v claude > /dev/null 2>&1; then
  CLAUDE_CONFIG_DIR="$R/home/.claude" claude plugin validate "$SOURCE/plugins/gojo" --strict > "$R/validate.log" 2>&1 && CLAUDE_CONFIG_DIR="$R/home/.claude" claude plugin validate "$SOURCE/.claude-plugin/marketplace.json" --strict >> "$R/validate.log" 2>&1 \
    && ok 'claude plugin validate --strict accepts the plugin and the marketplace' || { cat "$R/validate.log"; fail 'claude plugin validate'; }
else
  ok 'claude is not installed here; claude plugin validate is skipped (CI)'
fi
echo "PASS: $pass plugin tests"
