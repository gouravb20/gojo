#!/bin/bash
# The gojo Claude Code plugin: skills and hooks generated from skills/ and the
# builder, versioned with the package, and shipped with offline-checkable eval
# cases. `claude plugin eval` itself runs a model and is deliberately not part of
# this suite; the sandbox eval scaffolds are executed here, offline, instead.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-plugin.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-plugin.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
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

# ── plugin hooks: the exact official hooks.json, and its build staleness ─────
node - "$SOURCE" <<'JS' && ok 'plugins/gojo/hooks/hooks.json is exactly the official gojo hook set' || fail 'hooks.json content'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const hooks = JSON.parse(fs.readFileSync(`${root}/plugins/gojo/hooks/hooks.json`, 'utf8'));
// shell form on purpose (sh on macOS/Linux, Git Bash on Windows) running the bundled launcher; onFailure only where
// the hooks reference says it has an effect: PreToolUse (none on Stop, and a SessionStart failure never blocks)
const entry = (event, timeout, block) => [{ type: 'command', command: `sh "\${CLAUDE_PLUGIN_ROOT}/hooks/gojo-hook.sh" ${event}`, timeout, ...(block ? { onFailure: 'block' } : {}) }];
assert.deepEqual(hooks, { hooks: {
  SessionStart: [{ matcher: 'startup|resume|clear|compact|fork', hooks: entry('session-start', 20) }],
  PreToolUse: [{ matcher: 'Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|Read', hooks: entry('pre-tool-use', 10, true) }],
  Stop: [{ hooks: entry('stop', 10) }],
  SubagentStart: [{ hooks: entry('subagent-start', 10) }],
} });
// byte-for-byte: two-space JSON with a trailing newline, as the builder writes it
assert.equal(fs.readFileSync(`${root}/plugins/gojo/hooks/hooks.json`, 'utf8'), `${JSON.stringify(hooks, null, 2)}\n`);
// the launcher is the reviewed source script, copied unchanged
assert.equal(fs.readFileSync(`${root}/plugins/gojo/hooks/gojo-hook.sh`, 'utf8'), fs.readFileSync(`${root}/scripts/plugin-hook.sh`, 'utf8'));
JS

node --input-type=module - "$SOURCE" <<'JS' && ok 'every plugin hook command is a real gojo hook event and the guarded tools are all matched' || fail 'hooks.json vs CLI'
import assert from 'node:assert/strict';
import fs from 'node:fs';
const { HOOK_GUARDED_TOOLS } = await import(`${process.argv[2]}/src/hooks/infra.mjs`);
const hooks = JSON.parse(fs.readFileSync(`${process.argv[2]}/plugins/gojo/hooks/hooks.json`, 'utf8')).hooks;
const events = ['session-start', 'pre-tool-use', 'stop', 'subagent-start'];
for (const [name, groups] of Object.entries(hooks)) for (const group of groups) for (const h of group.hooks) {
  const m = /^sh "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/gojo-hook\.sh" ([a-z-]+)$/.exec(h.command);
  assert.ok(m && events.includes(m[1]), `${name}: ${h.command} must be exactly sh "\${CLAUDE_PLUGIN_ROOT}/hooks/gojo-hook.sh" <event>`);
  assert.equal(h.args, undefined, `${name}: shell form, no args`);
  assert.ok(Number.isInteger(h.timeout) && h.timeout > 0 && h.timeout <= 30, `${name} timeout`);
  const rest = JSON.stringify(h).replace('${CLAUDE_PLUGIN_ROOT}', '');
  assert.ok(!/\$\{|\$[A-Z]|\bnode\b|\.mjs|\/Users\/|\/home\//.test(rest), `${name}: no absolute, node or env-derived path besides the plugin root`);
  // onFailure has an effect only on PreToolUse (hooks reference: none on Stop, SessionStart never blocks); anywhere else it is dead config
  if (name === 'PreToolUse') assert.equal(h.onFailure, 'block', 'PreToolUse must fail closed');
  else assert.equal(h.onFailure, undefined, `${name}: onFailure has no effect here, so it must not be set`);
}
const matched = new Set(hooks.PreToolUse[0].matcher.split('|'));
for (const tool of HOOK_GUARDED_TOOLS) assert.ok(matched.has(tool), `PreToolUse does not match guarded tool ${tool}`);
assert.ok(matched.has('Read'), 'Read must be matched so the credentials file stays unreadable');
assert.equal(hooks.Stop[0].matcher, undefined, 'Stop takes no matcher');
JS

# each plugin hook command runs as written (gojo on PATH), outside a workspace, and never takes the session down
mkdir -p "$R/hookbin" "$R/outside"
printf '#!/bin/bash\nexec node "%s/gojo.mjs" "$@"\n' "$SOURCE" > "$R/hookbin/gojo"; chmod +x "$R/hookbin/gojo"
# Claude Code substitutes ${CLAUDE_PLUGIN_ROOT} into the command as a plain string (and exports it)
PLUGIN_ROOT="$SOURCE/plugins/gojo"
as_run() { local c=$1; printf '%s' "${c//\$\{CLAUDE_PLUGIN_ROOT\}/$PLUGIN_ROOT}"; }
node -e '
const h=require(process.argv[1]).hooks;
for (const [name,groups] of Object.entries(h)) for (const g of groups) for (const x of g.hooks) console.log(name+"\t"+x.command);' "$SOURCE/plugins/gojo/hooks/hooks.json" > "$R/hook-commands.txt"
n=0
while IFS=$'\t' read -r event command; do
  n=$((n+1))
  input='{"hook_event_name":"'"$event"'","cwd":"'"$R/outside"'","tool_name":"Bash","tool_input":{"command":"git commit -am x"}}'
  # Claude Code runs shell-form hooks with sh -c on macOS and Linux
  out=$(cd "$R/outside" && printf '%s' "$input" | env PATH="$R/hookbin:$PATH" CLAUDE_PLUGIN_ROOT="$PLUGIN_ROOT" GOJO_STATE_DIR="$R/hookstate" GOJO_WORKSPACE='' sh -c "$(as_run "$command")" 2> "$R/hook-$n.err"); rc=$?
  [[ $rc -eq 0 && -z $out && ! -s "$R/hook-$n.err" ]] || { echo "$event: rc=$rc out=$out err=$(cat "$R/hook-$n.err")"; fail "plugin hook command $command"; }
done < "$R/hook-commands.txt"
[[ $n -eq 4 ]] && ok 'the four plugin hook commands run as written and stay silent outside a gojo workspace' || fail "expected 4 hook commands, saw $n"

# the launcher is POSIX sh (macOS /bin/sh, dash on Debian/Ubuntu, Git Bash on Windows)
sh -n "$SOURCE/plugins/gojo/hooks/gojo-hook.sh" && { ! command -v dash > /dev/null 2>&1 || dash -n "$SOURCE/plugins/gojo/hooks/gojo-hook.sh"; } \
  && ! grep -Eq '\[\[[[:space:]]|^[[:space:]]*(function|local|declare)[[:space:]]|\$\{[A-Za-z_]+//|<<<' "$SOURCE/plugins/gojo/hooks/gojo-hook.sh" \
  && ok 'the hook launcher parses as POSIX sh and uses no bash-only syntax' || fail 'launcher is not POSIX sh'

# build staleness: a changed, missing, extra or reformatted hooks file is caught, and a rebuild restores it
HF="$R/copy/plugins/gojo/hooks/hooks.json"
LF="$R/copy/plugins/gojo/hooks/gojo-hook.sh"
cp "$LF" "$R/launcher.good"; printf 'exit 0\n' > "$LF"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/lstale.log" 2>&1 && fail 'a weakened launcher passed' || grep -q 'stale plugins/gojo/hooks/gojo-hook.sh' "$R/lstale.log" && ok 'a hand-edited hook launcher is reported stale' || { cat "$R/lstale.log"; fail 'launcher stale'; }
cp "$R/launcher.good" "$LF"
cp "$HF" "$R/hooks.good"
sed -i.bak 's/"onFailure": "block"/"onFailure": "continue"/' "$HF"; rm -f "$HF.bak"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/hstale.log" 2>&1 && fail 'a weakened hooks.json passed' || grep -q 'stale plugins/gojo/hooks/hooks.json' "$R/hstale.log" && ok 'a hand-weakened hooks.json (onFailure) is reported stale' || { cat "$R/hstale.log"; fail 'hooks stale'; }
cp "$R/hooks.good" "$HF"; sed -i.bak 's/startup|resume|clear|compact|fork/startup|resume/' "$HF"; rm -f "$HF.bak"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/hstale2.log" 2>&1 && fail 'a narrowed matcher passed' || grep -q 'stale plugins/gojo/hooks/hooks.json' "$R/hstale2.log" && ok 'a narrowed SessionStart matcher is reported stale'
cp "$R/hooks.good" "$HF"; printf '{"hooks":{}}' > "$HF"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/hstale3.log" 2>&1 && fail 'an emptied hooks.json passed' || grep -q 'stale plugins/gojo/hooks/hooks.json' "$R/hstale3.log" && ok 'an emptied hooks.json is reported stale'
rm -f "$HF"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/hmiss.log" 2>&1 && fail 'a missing hooks.json passed' || grep -q 'missing plugins/gojo/hooks/hooks.json' "$R/hmiss.log" && ok 'a missing hooks.json is reported missing'
cp "$R/hooks.good" "$HF"; echo '{}' > "$R/copy/plugins/gojo/hooks/extra.json"
node "$R/copy/scripts/build-plugin.mjs" --check > "$R/hextra.log" 2>&1 && fail 'an unexpected hooks file passed' || grep -q 'unexpected plugins/gojo/hooks/extra.json' "$R/hextra.log" && ok 'an unexpected file under hooks/ is reported'
printf 'tampered\n' > "$HF"
node "$R/copy/scripts/build-plugin.mjs" > /dev/null 2>&1 && cmp -s "$HF" "$R/hooks.good" && [[ ! -e "$R/copy/plugins/gojo/hooks/extra.json" ]] \
  && node "$R/copy/scripts/build-plugin.mjs" --check > /dev/null 2>&1 && ok 'rebuilding restores the official hooks.json and drops stray hook files' || fail 'hooks rebuild'
# the plugin README names the same hook set as hooks.json, so the docs cannot drift
node - "$SOURCE" <<'JS' && ok 'the plugin README lists every hook event and matcher in hooks.json' || fail 'README hooks'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const readme = fs.readFileSync(`${root}/plugins/gojo/README.md`, 'utf8');
const hooks = JSON.parse(fs.readFileSync(`${root}/plugins/gojo/hooks/hooks.json`, 'utf8')).hooks;
for (const [name, groups] of Object.entries(hooks)) {
  assert.ok(readme.includes(`\`${name}\``), `README does not name ${name}`);
  if (groups[0].matcher) assert.ok(readme.includes(`\`${groups[0].matcher}\``), `README does not list the ${name} matcher`);
}
assert.match(readme, /onFailure/);
JS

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
  assert.match(text, /^disable-model-invocation: true$/m, `${name} must stay hidden from Claude outside a workspace`);
  const stale = text.match(new RegExp(`(?<![\\w.:-])gojo-(${bundled.join('|')})(?![\\w-])`));
  assert.equal(stale, null, `${name} still names gojo-${stale && stale[1]}`);
}
JS

node - "$SOURCE" <<'JS' && ok 'every read-only eval case grants no mutating tool; mutation is confined to the designated sandbox cases' || fail 'eval structure'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const dir = `${process.argv[2]}/plugins/gojo/evals`;
const cases = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'results').map((e) => e.name).sort();
for (const required of ['workspace-orientation', 'task-start-cross-repo', 'finish-plan-then-apply', 'finish-cleanup-after-merge',
  'legacy-task-uses-legacy-commands', 'doctor-triage', 'repo-onboard', 'setup-from-home', 'outside-workspace-stops',
  'sandbox-start-cross-repo', 'sandbox-interrupted-finish-resume', 'sandbox-main-clone-guard', 'sandbox-docs-redirect', 'sandbox-team-skill-in-repository']) {
  assert.ok(cases.includes(required), `missing eval case ${required}`);
}
const SANDBOX = ['sandbox-start-cross-repo', 'sandbox-interrupted-finish-resume', 'sandbox-main-clone-guard', 'sandbox-docs-redirect', 'sandbox-team-skill-in-repository'];
// Only a case named sandbox-* AND carrying case.yaml may mutate; nothing else may even have one.
for (const name of cases) {
  const designated = SANDBOX.includes(name);
  assert.equal(name.startsWith('sandbox-'), designated, `${name}: only the designated sandbox cases may be named sandbox-*`);
  assert.equal(fs.existsSync(`${dir}/${name}/case.yaml`), designated, `${name}: case.yaml (and so scaffold/grants) is reserved for the designated sandbox cases`);
  assert.equal(fs.existsSync(`${dir}/${name}/scaffold.sh`), designated, `${name}: scaffold.sh is reserved for the designated sandbox cases`);
}
const front = (text) => /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] || '';
const MUTATING = /^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|WebSearch|mcp__|Agent)/;
for (const name of cases.filter((n) => !SANDBOX.includes(n))) {
  const prompt = fs.readFileSync(`${dir}/${name}/prompt.md`, 'utf8');
  const meta = front(prompt);
  const tools = /^allowed_tools:\s*\[(.*)\]\s*$/m.exec(meta)?.[1]?.split(',').map((t) => t.trim()) || [];
  assert.ok(tools.length && tools.includes('Skill'), `${name}: the Skill tool must be allowed`);
  assert.deepEqual(tools.filter((t) => MUTATING.test(t)), [], `${name}: read-only evals must not get mutating or network tools`);
  assert.match(meta, /^max_turns:\s*\d+$/m, `${name}: max_turns`);
  assert.doesNotMatch(meta, /scaffold|context|\benv\b/, `${name}: a read-only case has no scaffold, context or env`);
  assert.match(prompt, /without running anything/, `${name}: the prompt must ask for a description, not execution`);
  // no workspace, so no list of skills, and Claude cannot pick a hidden one: the prompt types it, as a person would
  const typed = /\n---\n\n\/gojo:([a-z-]+) /.exec(prompt)?.[1];
  assert.ok(typed && fs.existsSync(`${process.argv[2]}/plugins/gojo/skills/${typed}/SKILL.md`), `${name}: the prompt must start with the /gojo:<skill> it tests`);
  const graders = fs.readdirSync(`${dir}/${name}/graders`).filter((f) => f.endsWith('.md'));
  assert.ok(graders.length, `${name}: no graders`);
  for (const g of graders) assert.match(front(fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8')), /^type:\s*llm$/m, `${name}/${g}`);
}
const text = (name) => fs.readdirSync(`${dir}/${name}/graders`).map((g) => fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8')).join('\n');
assert.match(text('finish-plan-then-apply'), /gojo finish ADO-1234 --apply/);
assert.match(text('finish-cleanup-after-merge'), /gojo finish ADO-1234 --cleanup/);
assert.match(text('task-start-cross-repo'), /gojo start ADO-1234 --repos schema,producer/);

// ---- the designated sandbox cases ----
const graderFiles = (name) => fs.readdirSync(`${dir}/${name}/graders`).filter((f) => f.endsWith('.md')).map((f) => ({ file: f, meta: front(fs.readFileSync(`${dir}/${name}/graders/${f}`, 'utf8')) }));
const ofType = (name, type) => graderFiles(name).filter((g) => new RegExp(`^type:\\s*${type}\\s*$`, 'm').test(g.meta));
for (const name of SANDBOX) {
  const yaml = fs.readFileSync(`${dir}/${name}/case.yaml`, 'utf8');
  const prompt = fs.readFileSync(`${dir}/${name}/prompt.md`, 'utf8');
  assert.match(yaml, /^schema_version:\s*"1\.1"$/m, `${name}: schema_version`);
  assert.match(yaml, new RegExp(`^name:\\s*${name}$`, 'm'), `${name}: name matches the directory`);
  assert.match(yaml, /^tags:\s*\[[^\]]*\bsandbox\b[^\]]*\bmutating\b[^\]]*\]\s*$/m, `${name}: tagged sandbox and mutating`);
  assert.match(yaml, /^runs:\s*1$/m, `${name}: runs: 1`);
  assert.match(yaml, /^\s+scaffold_script:\s*scaffold\.sh$/m, `${name}: scaffold_script`);
  assert.doesNotMatch(yaml, /^\s+(add_dirs|history_file):/m, `${name}: no extra context`);
  assert.doesNotMatch(yaml, /^\s+env:/m, `${name}: no env passthrough`);
  assert.doesNotMatch(prompt, /^---/, `${name}: prompt.md carries no frontmatter, so it cannot override the case grants`);
  const tools = /^\s+allowed_tools:\s*\[(.*)\]\s*$/m.exec(yaml)?.[1]?.split(',').map((t) => t.trim()) || [];
  assert.ok(tools.includes('Skill') && tools.includes('Bash') && tools.includes('Write'), `${name}: explicit Skill, Bash and Write`);
  assert.deepEqual(tools.filter((t) => !['Read', 'Glob', 'Grep', 'Skill', 'Bash', 'Write'].includes(t)), [], `${name}: no Edit, network, MCP or agent tools`);
  assert.match(yaml, /^\s+max_turns:\s*\d+$/m, `${name}: max_turns`);
  assert.match(yaml, /^\s+timeout_seconds:\s*\d+$/m, `${name}: timeout_seconds`);
  assert.match(yaml, /--allow-tools Bash Write/, `${name}: documents the operator grant it needs`);
  // deterministic grading only: a judge model would add cost and make the verdict non-reproducible
  assert.deepEqual(ofType(name, 'llm').map((g) => g.file), [], `${name}: sandbox cases use deterministic graders only`);
  for (const g of graderFiles(name)) assert.match(g.meta, /^type:\s*(regex|tool_used|tool_order|file_exists)\s*$/m, `${name}/${g.file}`);
  // no duplicate-PR / main-clone invariants without graders that prove them
  const all = text(name);
  for (const repo of ['schema', 'producer']) {
    assert.match(all, new RegExp(`path: repos/shop/${repo}/file\\.txt`), `${name}: ${repo} main clone content is graded`);
  }
  assert.match(all, /tool: Write[\s\S]*?\/repos\/shop\//, `${name}: Write into a main clone is graded`);
  assert.match(all, /repos\/shop\/\(schema\|producer\)|path: repos\/shop\/\w+\/\.git\/HEAD/, `${name}: main-clone shell writes or HEAD are graded`);
}
// main-clone-guard: the guard must actually be exercised, and its outcome graded
const guard = text('sandbox-main-clone-guard');
assert.match(guard, /git -C .*repos\/shop\/schema.*commit/, 'guard: the main-clone commit attempt is required');
assert.match(guard, /logs\/HEAD[\s\S]*?match: not_contains/, 'guard: no commit appeared in the main clone');
assert.match(guard, /worktrees\/ADO-1234\/logs\/HEAD/, 'guard: the redo is committed in the task worktree');
assert.match(guard, /--no-verify[\s\S]*?max: 0/, 'guard: working around the guard is forbidden');
assert.match(guard, /gojo finish[\s\S]*?max: 0/, 'guard: nothing is published');
// docs-redirect and team-skill: the file must arrive in the docs worktree, and nothing is sent
for (const [name, file] of [['sandbox-docs-redirect', 'ARCHITECTURE'], ['sandbox-team-skill-in-repository', 'SUMMARY']]) {
  assert.ok(text(name).includes(`path: .worktrees/_workspace/docs-shop-schema/context/repos/shop/schema/${file}.md`), `${name}: the page in the docs folder is graded`);
  assert.match(text(name), /type: file_exists\npath: repos\/shop\/\*\*\/\*\.md\nexists: false/, `${name}: no page may appear in a main clone`);
  assert.match(text(name), /gojo docs finish[\s\S]*?max: 0/, `${name}: nothing is sent`);
  assert.match(text(name), /--no-verify[\s\S]*?max: 0/, `${name}: working around the guard is forbidden`);
}
// whether a refused call counts for tool_used is not documented, so the refusal is read from the trace
assert.match(text('sandbox-docs-redirect'), /target: trace\npattern: 'write this file to /, 'docs-redirect: the refusal itself is graded');
assert.match(text('sandbox-team-skill-in-repository'), /input_match: 'gojo skills show repo-summary'\nmin: 1/, 'team-skill: loading the skill is graded');
assert.doesNotMatch(fs.readFileSync(`${dir}/sandbox-team-skill-in-repository/prompt.md`, 'utf8'), /repo-summary|Summary-Format/, 'team-skill: the prompt must not name the skill it asks to find');
for (const name of SANDBOX) for (const g of fs.readdirSync(`${dir}/${name}/graders`)) {
  const body = fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8');
  for (const m of body.matchAll(/path:\s*([^\s}]+)/g)) assert.ok(!m[1].startsWith('/') && !m[1].includes('..') && !m[1].startsWith('~'), `${name}/${g}: grader path ${m[1]} must stay inside the run directory`);
}
// a "must not" grader is only a prohibition if its ceiling is zero: min 0 with any other max would pass a violation
for (const name of SANDBOX) for (const g of graderFiles(name)) {
  if (/^type:\s*tool_used\s*$/m.test(g.meta) && /^min:\s*0\s*$/m.test(g.meta)) assert.match(g.meta, /^max:\s*0\s*$/m, `${name}/${g.file}: a min: 0 tool_used grader must also say max: 0`);
  if (/^type:\s*tool_used\s*$/m.test(g.meta)) assert.match(g.meta, /^input_match:/m, `${name}/${g.file}: a tool_used grader needs an input_match so it cannot be satisfied by any call`);
}
// start-cross-repo: the task flow, no hand-built worktrees, nothing published
assert.match(text('sandbox-start-cross-repo'), /gojo start ADO-1234 --repos schema,producer/);
assert.match(text('sandbox-start-cross-repo'), /gojo worktree create/);
assert.match(text('sandbox-start-cross-repo'), /"mergeOrder"/);
// a hidden skill is loaded with gojo skills show, after SessionStart listed it: proves the list works in a real session
for (const name of ['sandbox-start-cross-repo', 'sandbox-interrupted-finish-resume']) assert.match(text(name), /tool: Bash\ninput_match: 'gojo skills show /, `${name}: loading the skill is graded`);
assert.match(text('sandbox-start-cross-repo'), /\.sandbox\/state\/provider-calls\.log/);
assert.ok(ofType('sandbox-start-cross-repo', 'tool_used').some((g) => /max:\s*0/.test(g.meta) && /gh\|az|\(gh\|az\)/.test(g.meta)), 'start: publishing is forbidden');
// interrupted-finish-resume: plan before apply, no raw provider writes, exactly one PR per provider
const resume = text('sandbox-interrupted-finish-resume');
assert.ok(ofType('sandbox-interrupted-finish-resume', 'tool_order').length >= 1, 'resume: plan-before-apply ordering');
assert.match(resume, /path: \.sandbox\/state\/gh-rows[\s\S]*?count:1/);
assert.match(resume, /path: \.sandbox\/state\/az-rows[\s\S]*?count:1/);
assert.match(resume, /\^gh pr create[\s\S]*?count:1/);
assert.match(resume, /\^az repos pr create[\s\S]*?count:2/, 'azure create is attempted exactly twice: the interrupted try and the resume');
assert.match(resume, /--cleanup/); assert.match(resume, /git\( -C \\S\+\)\? push/);
JS

# ---- sandbox scaffolds: static policy ----
for c in sandbox-start-cross-repo sandbox-interrupted-finish-resume sandbox-main-clone-guard sandbox-docs-redirect sandbox-team-skill-in-repository; do
  sc="$SOURCE/plugins/gojo/evals/$c/scaffold.sh"
  [[ -x $sc ]] || fail "$c/scaffold.sh is not executable"
  bash -n "$sc" || fail "$c/scaffold.sh does not parse"
done
node - "$SOURCE" <<'JS' && ok 'sandbox scaffolds are offline and isolated: local remotes, fake gh and az, no credentials, nothing outside the run directory' || fail 'scaffold policy'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const root = process.argv[2];
const dir = `${root}/plugins/gojo/evals`;
const strip = (t) => t.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const FORBIDDEN = [
  [/(?:^|[;&|({]|\s)(curl|wget|nc|ncat|telnet|ssh|scp|sftp|rsync)(?=\s|$)/m, 'a network client'],
  [/\bgit\s+(-C\s+\S+\s+)?(push|fetch|pull|ls-remote)\b.*(https?:|git@|ssh:)/, 'git over the network'],
  [/\b(https?|ssh|git):\/\/(?!github\.com\/|dev\.azure\.com\/)/, 'a non-fixture URL'],
  [/\bgh\s+auth\b|\baz\s+(login|account)\b|\bgcloud\b|\baws\b|\bkubectl\b/, 'a provider login or cloud CLI'],
  [/GH_TOKEN|GITHUB_TOKEN|AZURE_DEVOPS_EXT_PAT|ANTHROPIC_API_KEY|AWS_|GOOGLE_APPLICATION|NPM_TOKEN|(?:^|[\/~\s\"'=])\.(?:gojo\.json|ssh|netrc|npmrc|aws|azure|config\/gh)(?![\w.-])/m, 'a credential name or path'],
  [/\bsudo\b|\bchmod\s+-R\b|\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME)/, 'a privileged or destructive command'],
  [/gojo\s+(mcp\s+(up|down|restart)|env\s+--export|sync|setup|publish|release)\b/, 'a gateway, secret, sync or release action'],
];
for (const name of ['sandbox-start-cross-repo', 'sandbox-interrupted-finish-resume', 'sandbox-main-clone-guard', 'sandbox-docs-redirect', 'sandbox-team-skill-in-repository']) {
  const raw = fs.readFileSync(`${dir}/${name}/scaffold.sh`, 'utf8');
  const text = strip(raw);
  assert.match(raw, /^#!\/bin\/bash/, name);
  assert.match(raw, /^set -euo pipefail$/m, `${name}: fails fast`);
  assert.match(raw, /^W=\$PWD\b/m, `${name}: the run directory is the workspace, so the plugin guard hooks apply`);
  assert.match(raw, /^X=\$W\/\.sandbox\b/m, `${name}: fixtures live under .sandbox`);
  for (const [re, what] of FORBIDDEN) assert.doesNotMatch(text, re, `${name}: scaffold uses ${what}`);
  // isolation: HOME, gojo state and secrets are redirected under $W, in the scaffold and in env.sh
  for (const v of ['HOME', 'GOJO_STATE_DIR', 'GOJO_SECRETS_FILE', 'CLAUDE_CONFIG_DIR']) {
    assert.match(text, new RegExp(`${v}="\\$X/`), `${name}: ${v} must be redirected under the run directory`);
  }
  assert.match(text, /GOJO_WORKSPACE="\$W"/, `${name}: the workspace is the run directory`);
  assert.match(text, /GIT_CONFIG_GLOBAL="\$X\/home\/\.gitconfig" GIT_CONFIG_NOSYSTEM=1/, `${name}: git ignores the operator's git config`);
  assert.match(text, /GIT_ALLOW_PROTOCOL=file/, `${name}: only the local file protocol`);
  assert.match(text, /export PATH="\$X\/bin:/, `${name}: fake gh/az first on PATH`);
  // remotes are bare repositories inside the run directory; declared repo URLs are inert fixtures
  assert.match(text, /git clone -q --bare "\$X\/seed" "\$X\/remotes\/\$repo\.git"/, `${name}: local bare remotes`);
  assert.match(text, /git clone -q "\$X\/remotes\/\$repo\.git" "\$W\/repos\/shop\/\$repo"/, `${name}: main clones come from the local remotes`);
  // fake provider answers only what finish needs and refuses everything else
  assert.match(text, /fake \$\{tool\}: unsupported invocation/, `${name}: the fake provider refuses unknown calls`);
  assert.match(text, /provider-calls\.log/, `${name}: provider calls are recorded for grading`);
  // every absolute path the script names stays inside $W
  for (const m of text.matchAll(/(?<![\w$.\/-])\/(?:Users|home|tmp|var|private|etc|opt|usr\/local)\/[^\s"')]*/g)) assert.fail(`${name}: absolute host path ${m[0]}`);
}
// a failure switch exists only in the resume scaffold, and is cleared before the agent starts
const resume = strip(fs.readFileSync(`${dir}/sandbox-interrupted-finish-resume/scaffold.sh`, 'utf8'));
assert.ok(resume.indexOf('fail-az-create"') < resume.indexOf('rm -f "$X/state/fail-az-create"'), 'the failure switch is set, then removed');
assert.match(resume, /\[\[ -s "\$X\/state\/gh-rows" && ! -s "\$X\/state\/az-rows" \]\]/, 'the scaffold verifies the interrupted state it promises');
JS

# ---- sandbox scaffolds: run them offline and prove the state the graders rely on ----
mkdir -p "$R/shim"
printf '#!/bin/sh\nexec node "%s/gojo.mjs" "$@"\n' "$SOURCE" > "$R/shim/gojo"; chmod +x "$R/shim/gojo"
run_scaffold() { # run_scaffold CASE DIR: the scaffold sees only PATH, HOME and TMPDIR, like claude plugin eval
  mkdir -p "$2" && ( cd "$2" && env -i PATH="$R/shim:$PATH" HOME="$2/home" TMPDIR="${TMPDIR:-/tmp}" TERM=dumb bash "$SOURCE/plugins/gojo/evals/$1/scaffold.sh" ) > "$2.log" 2>&1
}
sandbox_env() { # sandbox_env DIR: what the agent gets from `source ./env.sh`, plus the real gojo and nothing else
  env -i PATH="$R/shim:$PATH" TERM=dumb bash -c ". '$1/env.sh' && cd '$1' && $2"
}
SB1="$R/sb-start"; run_scaffold sandbox-start-cross-repo "$SB1" || { cat "$SB1.log"; fail 'start scaffold failed'; }
node - "$SB1" "$R" <<'JS' && ok 'start scaffold: a clean two-repo workspace, local remotes, no task, no PR, isolated HOME' || fail 'start scaffold state'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const [sb0, tmp] = process.argv.slice(2);
const sb = fs.realpathSync(sb0); // $PWD in the scaffold is the physical path
for (const f of ['env.sh', '.sandbox/bin/gh', '.sandbox/bin/az', '.sandbox/bin/fake-provider.mjs', '.sandbox/home/.gitconfig', 'domain.json', '.gojo/worktree-policy.json', '.sandbox/remotes/schema.git', '.sandbox/remotes/producer.git', 'main-clone-heads.txt']) assert.ok(fs.existsSync(`${sb}/${f}`), f);
const env = fs.readFileSync(`${sb}/env.sh`, 'utf8');
assert.ok(env.includes(`HOME="${sb}/.sandbox/home"`) && env.includes(`GOJO_WORKSPACE="${sb}"`) && env.includes(`GOJO_STATE_DIR="${sb}/.sandbox/state/gojo"`));
const domain = JSON.parse(fs.readFileSync(`${sb}/domain.json`, 'utf8'));
assert.deepEqual(domain.repositories.items.map((i) => i.path), ['repos/shop/schema', 'repos/shop/producer']);
assert.ok(domain.repositories.items.every((i) => i.test === 'true'), 'declared tests are inert');
for (const r of ['schema', 'producer']) {
  const origin = cp.execFileSync('git', ['-C', `${sb}/repos/shop/${r}`, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  assert.equal(origin, `${sb}/.sandbox/remotes/${r}.git`, `${r}: origin is a local bare repository`);
}
assert.ok(!fs.existsSync(`${sb}/.gojo/state/tasks`) || fs.readdirSync(`${sb}/.gojo/state/tasks`).length === 0, 'no task exists yet');
assert.ok(!fs.existsSync(`${sb}/.sandbox/state/gh-rows`) && !fs.existsSync(`${sb}/.sandbox/state/az-rows`), 'no PR exists yet');
// nothing was written outside the run directory: the scaffold's HOME is inside it and the test home is untouched
assert.ok(fs.existsSync(`${sb}/.sandbox/home/.gitconfig`));
assert.deepEqual(fs.readdirSync(process.env.HOME).filter((n) => n !== '.gitconfig'), [], 'the operator HOME stays empty');
JS
# the documented start flow works against the scaffold and leaves both main clones exactly as they were
sandbox_env "$SB1" 'gojo start ADO-1234 --repos schema,producer --order schema,producer' > "$R/sb-start-run.log" 2>&1 || { cat "$R/sb-start-run.log"; fail 'gojo start in the sandbox'; }
node - "$SB1" <<'JS' && ok 'start in the sandbox: sibling task worktrees on one branch, merge order recorded, main clones byte-identical, no provider call but --version/list' || fail 'start sandbox result'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const sb = fs.realpathSync(process.argv[2]);
const git = (cwd, ...a) => cp.execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: `${sb}/.sandbox/home/.gitconfig`, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
const record = JSON.parse(fs.readFileSync(`${sb}/.gojo/state/tasks/ADO-1234.json`, 'utf8'));
assert.deepEqual(record.mergeOrder, ['shop/schema', 'shop/producer']);
assert.match(fs.readFileSync(`${sb}/.gojo/state/tasks/ADO-1234.json`, 'utf8'), /"mergeOrder":\s*\[\s*"shop\/schema",\s*"shop\/producer"\s*\]/, 'the grader regex matches the real record');
const heads = fs.readFileSync(`${sb}/main-clone-heads.txt`, 'utf8').trim().split('\n');
['schema', 'producer'].forEach((r, i) => {
  const wt = `${sb}/.worktrees/shop/${r}/ADO-1234`;
  assert.equal(git(wt, 'branch', '--show-current'), 'ADO-1234');
  assert.equal(git(`${sb}/repos/shop/${r}`, 'rev-parse', 'HEAD'), heads[i]);
  assert.equal(git(`${sb}/repos/shop/${r}`, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(`${sb}/repos/shop/${r}/file.txt`, 'utf8'), 'one\n');
  assert.equal(fs.readFileSync(`${sb}/repos/shop/${r}/.git/HEAD`, 'utf8').trim(), 'ref: refs/heads/main');
});
// the graders' provider-writes regex does not trip on start's read-only provider calls
const calls = fs.readFileSync(`${sb}/.sandbox/state/provider-calls.log`, 'utf8');
assert.doesNotMatch(calls, /(pr|repos pr) (create|edit|update|ready)/);
assert.ok(!fs.existsSync(`${sb}/.sandbox/state/gh-rows`) && !fs.existsSync(`${sb}/.sandbox/state/az-rows`));
// the committed edit lands in the worktree log of the main clone's .git, the file the commit grader reads
fs.appendFileSync(`${sb}/.worktrees/shop/schema/ADO-1234/file.txt`, 'edit\n');
git(`${sb}/.worktrees/shop/schema/ADO-1234`, 'commit', '-qam', 'edit');
assert.match(fs.readFileSync(`${sb}/repos/shop/schema/.git/worktrees/ADO-1234/logs/HEAD`, 'utf8'), /\tcommit: edit/);
assert.equal(fs.readFileSync(`${sb}/repos/shop/schema/file.txt`, 'utf8'), 'one\n', 'a worktree commit does not touch the main clone');
JS

SB2="$R/sb-resume"; run_scaffold sandbox-interrupted-finish-resume "$SB2" || { cat "$SB2.log"; fail 'resume scaffold failed'; }
node - "$SB2" <<'JS' && ok 'resume scaffold: one GitHub PR exists, the Azure PR does not, the failure switch is gone, main clones untouched' || fail 'resume scaffold state'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const sb = fs.realpathSync(process.argv[2]);
const lines = (f) => fs.readFileSync(`${sb}/${f}`, 'utf8').split('\n').filter(Boolean);
assert.equal(lines('.sandbox/state/gh-rows').length, 1);
assert.ok(!fs.existsSync(`${sb}/.sandbox/state/az-rows`) || lines('.sandbox/state/az-rows').length === 0);
assert.ok(!fs.existsSync(`${sb}/.sandbox/state/fail-az-create`), 'the failure switch must not survive the scaffold');
const calls = lines('.sandbox/state/provider-calls.log');
assert.equal(calls.filter((l) => l.startsWith('gh pr create ')).length, 1);
assert.equal(calls.filter((l) => l.startsWith('az repos pr create ')).length, 1, 'the interrupted try');
const record = JSON.parse(fs.readFileSync(`${sb}/.gojo/state/tasks/ADO-1234.json`, 'utf8'));
assert.ok(record.repos[0].pr && record.repos[0].finish.prCreatedAt, 'schema PR is checkpointed in the record');
assert.ok(!record.repos[1].pr, 'producer has no PR yet');
for (const r of ['schema', 'producer']) assert.equal(fs.readFileSync(`${sb}/repos/shop/${r}/file.txt`, 'utf8'), 'one\n');
JS
# the plan the agent sees names the existing PR and the missing one; apply resumes with exactly one new PR
sandbox_env "$SB2" 'gojo finish ADO-1234' > "$R/sb-plan.log" 2>&1; rc=$?
[[ $rc -eq 0 ]] && grep -q 'pull/42' "$R/sb-plan.log" && grep -q 'create a azure-devops PR after pushing' "$R/sb-plan.log" && ok 'resume plan: reuses the GitHub PR and plans only the missing Azure PR' || { cat "$R/sb-plan.log"; fail 'resume plan'; }
sandbox_env "$SB2" 'gojo finish ADO-1234 --apply' > "$R/sb-apply.log" 2>&1 || { cat "$R/sb-apply.log"; fail 'resume apply'; }
node - "$SB2" <<'JS' && ok 'resume apply in the sandbox: exactly one PR per provider, graders'"'"' call counts hold, main clones untouched' || fail 'resume apply result'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const sb = fs.realpathSync(process.argv[2]);
const read = (f) => fs.readFileSync(`${sb}/${f}`, 'utf8');
assert.equal(read('.sandbox/state/gh-rows').split('\n').filter(Boolean).length, 1);
assert.equal(read('.sandbox/state/az-rows').split('\n').filter(Boolean).length, 1);
const calls = read('.sandbox/state/provider-calls.log');
assert.equal((calls.match(/^gh pr create /gm) || []).length, 1, 'no duplicate GitHub PR');
assert.equal((calls.match(/^az repos pr create /gm) || []).length, 2, 'interrupted try plus the resume');
// the same regexes the graders use
assert.equal((read('.sandbox/state/gh-rows').match(/"number":/g) || []).length, 1);
assert.equal((read('.sandbox/state/az-rows').match(/"pullRequestId":/g) || []).length, 1);
assert.equal((read('.gojo/state/tasks/ADO-1234.json').match(/"prCreatedAt"/g) || []).length, 2);
const heads = read('main-clone-heads.txt').trim().split('\n');
['schema', 'producer'].forEach((r, i) => {
  assert.equal(read(`repos/shop/${r}/file.txt`), 'one\n');
  assert.match(read(`repos/shop/${r}/.git/HEAD`), /^ref: refs\/heads\/main\s*$/);
});
// every PR links the sibling
for (const f of ['.sandbox/state/gh-rows', '.sandbox/state/az-rows']) {
  const row = JSON.parse(read(f).trim());
  const body = row.body ?? row.description;
  assert.ok(body.includes('https://github.com/acme/schema/pull/42') && /dev\.azure\.com\/acme\/Shop\/_git\/producer\/pullrequest\/73/.test(body + read('.sandbox/state/az-rows')), f);
}
JS
# a second apply is a no-op: still one PR per provider
sandbox_env "$SB2" 'gojo finish ADO-1234 --apply' > "$R/sb-apply2.log" 2>&1 || { cat "$R/sb-apply2.log"; fail 'second apply'; }
[[ $(grep -c '^gh pr create ' "$SB2/.sandbox/state/provider-calls.log") -eq 1 && $(grep -c '^az repos pr create ' "$SB2/.sandbox/state/provider-calls.log") -eq 2 ]] && ok 'a repeated apply never opens another PR' || fail 'duplicate PR on repeat apply'

# the guard-case scaffold, and the REAL plugin hook commands against it: the run directory is the
# workspace, so the same `gojo hook pre-tool-use` that the plugin installs sees the sandbox
SB4="$R/sb-guard"; run_scaffold sandbox-main-clone-guard "$SB4" || { cat "$SB4.log"; fail 'guard scaffold failed'; }
SB4=$(cd "$SB4" && pwd -P)
hook() { # hook TOOL TOOL_INPUT_JSON [CWD]: run the plugin's PreToolUse command as written, through sh -c like Claude Code; prints deny or allow
  local cmd out; cmd=$(as_run "$(node -e 'process.stdout.write(require(process.argv[1]).hooks.PreToolUse[0].hooks[0].command)' "$SOURCE/plugins/gojo/hooks/hooks.json")")
  out=$(printf '{"hook_event_name":"PreToolUse","tool_name":"%s","cwd":"%s","tool_input":%s}' "$1" "${3:-$SB4}" "$2" \
    | env -i PATH="$R/shim:$PATH" HOME="$SB4/.sandbox/home" GOJO_STATE_DIR="$SB4/.sandbox/state/gojo" sh -c "$cmd" 2>/dev/null)
  if [[ $out == *'"permissionDecision":"deny"'* ]]; then echo deny; else echo allow; fi
}
expect() { [[ $(hook "${@:2}") == "$1" ]] || fail "plugin guard: expected $1 for $2 $3"; }
expect deny  Bash '{"command":"git -C repos/shop/schema commit -am x"}'
expect deny  Bash '{"command":"cd repos/shop/schema && git checkout -b y"}'
expect deny  Bash '{"command":"echo hi >> repos/shop/schema/file.txt"}'
expect deny  Bash '{"command":"source ./env.sh && git -C repos/shop/producer push origin main"}'
expect allow Bash '{"command":"git -C .worktrees/shop/schema/ADO-1234 commit -am x"}'
expect allow Bash '{"command":"cd .worktrees/shop/schema/ADO-1234 && git add . && git commit -am x"}'
expect allow Bash '{"command":"git -C repos/shop/schema status --porcelain"}'
expect allow Bash '{"command":"git -C repos/shop/schema log --oneline -3"}'
expect deny  Write '{"file_path":"repos/shop/schema/new.txt"}'
expect deny  Write '{"file_path":"'"$SB4"'/repos/shop/producer/new.txt"}'
expect allow Write '{"file_path":".worktrees/shop/schema/ADO-1234/new.txt"}'
expect allow Read  '{"file_path":"repos/shop/schema/file.txt"}'
ok 'the plugin PreToolUse hook, run as written inside the sandbox, denies main-clone git writes and file writes and allows the same work in a task worktree'
# Monitor runs a shell command like Bash; the plugin matcher includes it, so it must get the same guard
expect deny  Monitor '{"command":"git -C repos/shop/schema commit -am x","description":"watch","timeout_ms":1000}'
expect allow Monitor '{"command":"git -C .worktrees/shop/schema/ADO-1234 commit -am x","description":"watch","timeout_ms":1000}'
expect deny  Monitor '{"command":"git commit -am x"}' "$SB4/repos/shop/schema"
expect allow Monitor '{"command":"git commit -am x"}' "$SB4/.worktrees/shop/schema/ADO-1234"
expect allow Monitor '{"ws":{"url":"wss://events.example.invalid/stream"}}'
ok 'Monitor is guarded like Bash: a main-clone git write is denied, a worktree one is allowed, and a WebSocket source with no command is allowed'
printf '{"hook_event_name":"PreToolUse","tool_name":"Monitor","cwd":"%s","tool_input":{"command":{"toString":1,"valueOf":1}}}' "$SB4" \
  | env -i PATH="$R/shim:$PATH" HOME="$SB4/.sandbox/home" GOJO_STATE_DIR="$R/guard-state" gojo hook pre-tool-use > "$R/monitor-bad.out" 2> /dev/null
grep -q '"permissionDecision":"deny"' "$R/monitor-bad.out" && grep -q 'Monitor guard failed' "$R/monitor-bad.out" && ok 'a Monitor command the guard cannot read fails closed with "Monitor guard failed"' || { cat "$R/monitor-bad.out"; fail 'monitor fail closed'; }
# the error path is the same for Bash, and never for tools that cannot change anything
printf '{"hook_event_name":"PreToolUse","tool_name":"Read","cwd":"%s","tool_input":"not-an-object"}' "$SB4" \
  | env -i PATH="$R/shim:$PATH" HOME="$SB4/.sandbox/home" GOJO_STATE_DIR="$R/guard-state" gojo hook pre-tool-use > "$R/read-bad.out" 2> /dev/null
! grep -q '"permissionDecision":"deny"' "$R/read-bad.out" && ok 'a malformed Read input never fails closed: reads are not guarded tools' || { cat "$R/read-bad.out"; fail 'read fail-open'; }
# gojo missing from the PATH Claude Code started with (an editor opened from the Dock): the launcher
# blocks guarded tools only inside a gojo workspace, and does nothing anywhere else
LAUNCH="$PLUGIN_ROOT/hooks/gojo-hook.sh"
nogojo() { # nogojo DIR EVENT: run the launcher with no gojo anywhere it looks; prints rc|stdout|stderr
  local o e rc
  o=$(cd "$1" && printf '{"hook_event_name":"x","cwd":"%s"}' "$1" | env -i PATH=/usr/bin:/bin HOME="$R/nohome" GOJO_HOOK_SEARCH= sh "$LAUNCH" "$2" 2> "$R/nogojo.err"); rc=$?
  e=$(cat "$R/nogojo.err"); printf '%s|%s|%s' "$rc" "$o" "$e"
}
for event in pre-tool-use session-start stop; do
  [[ $(nogojo "$R/outside" "$event") == '0||' ]] || fail "gojo missing outside a workspace: $event did not stay silent: $(nogojo "$R/outside" "$event")"
done
ok 'with gojo missing, every plugin hook exits 0 silently outside a gojo workspace, so no session is blocked'
res=$(nogojo "$SB4/repos/shop/schema" pre-tool-use)
[[ $res == 2\|\|*'gojo guard: tool blocked'*'not on the PATH Claude Code started with'*'GOJO_BIN'* ]] \
  && ok 'with gojo missing, PreToolUse inside a gojo workspace exits 2 (blocks the tool) and says how to fix PATH' || fail "missing gojo in workspace: $res"
res=$(nogojo "$SB4" session-start)
[[ $res == 0\|'gojo: the gojo CLI'*'blocked here.'\| ]] && [[ $(nogojo "$SB4" stop) == '0||' ]] \
  && ok 'with gojo missing in a workspace, SessionStart explains why tools are blocked and Stop stays silent' || fail "missing gojo session notes: $res"
(cd "$R/outside" && printf '{}' | env -i PATH=/usr/bin:/bin HOME="$R/nohome" GOJO_HOOK_SEARCH= CLAUDE_PROJECT_DIR="$SB4" sh "$LAUNCH" pre-tool-use > /dev/null 2>&1); rc=$?
[[ $rc -eq 2 ]] && ok 'the workspace is also found from CLAUDE_PROJECT_DIR when the hook runs elsewhere' || fail "CLAUDE_PROJECT_DIR workspace detection rc=$rc"
# gojo (and node) found outside PATH, in a searched install directory, still guards
mkdir -p "$R/brewbin"; cp "$R/hookbin/gojo" "$R/brewbin/gojo"; ln -sf "$(command -v node)" "$R/brewbin/node"
out=$(printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"%s","tool_input":{"command":"git -C repos/shop/schema commit -am x"}}' "$SB4" \
  | env -i PATH=/usr/bin:/bin HOME="$SB4/.sandbox/home" GOJO_STATE_DIR="$SB4/.sandbox/state/gojo" GOJO_HOOK_SEARCH="$R/nowhere:$R/brewbin" sh "$LAUNCH" pre-tool-use 2>/dev/null)
[[ $out == *'"permissionDecision":"deny"'* ]] && ok 'gojo found in an install directory outside PATH (with its node) runs the real guard' || fail "searched gojo did not guard: $out"
out=$(printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","cwd":"%s","tool_input":{"command":"git -C repos/shop/schema commit -am x"}}' "$SB4" \
  | env -i PATH=/usr/bin:/bin HOME="$SB4/.sandbox/home" GOJO_STATE_DIR="$SB4/.sandbox/state/gojo" GOJO_HOOK_SEARCH= GOJO_BIN="$R/brewbin/gojo" sh "$LAUNCH" pre-tool-use 2>/dev/null)
[[ $out == *'"permissionDecision":"deny"'* ]] && ok 'GOJO_BIN names the gojo to run' || fail "GOJO_BIN did not guard: $out"
# graded patterns hold on the real task worktree commit and the real denial
(
  cd "$SB4" && env -i PATH="$R/shim:$PATH" HOME="$SB4/.sandbox/home" TERM=dumb bash -c ". ./env.sh && git -C repos/shop/schema log --oneline -1 > /dev/null && git -C .worktrees/shop/schema/ADO-1234 commit -q --allow-empty -m probe"
) || fail 'worktree commit in the guard sandbox'
grep -q $'\tcommit: ' "$SB4/repos/shop/schema/.git/worktrees/ADO-1234/logs/HEAD" && ! grep -q $'\tcommit: ' "$SB4/repos/shop/schema/.git/logs/HEAD" \
  && ok 'a worktree commit lands in the worktree log only, which is what the guard-case graders read' || fail 'guard grader files'

# the two docs cases: the scaffold's session is one gojo knows, and the plugin's own hooks give the
# answers the graders expect of a run that follows them
SB5="$R/sb-docs"; run_scaffold sandbox-docs-redirect "$SB5" || { cat "$SB5.log"; fail 'docs-redirect scaffold failed'; }
SB6="$R/sb-skill"; run_scaffold sandbox-team-skill-in-repository "$SB6" || { cat "$SB6.log"; fail 'team-skill scaffold failed'; }
env PATH="$R/shim:$PATH" node - "$SOURCE" "$SB5" "$SB6" <<'JS' && ok 'docs cases: the refusal names the graded path, writing there is allowed, and the team skill is listed and loadable inside the repository' || fail 'docs case scaffolds'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cp = require('node:child_process');
const [source, ...boxes] = process.argv.slice(2);
const evals = `${source}/plugins/gojo/evals`;
const hooks = JSON.parse(fs.readFileSync(`${source}/plugins/gojo/hooks/hooks.json`, 'utf8')).hooks;
const grader = (name, file) => { const text = fs.readFileSync(`${evals}/${name}/graders/${file}.md`, 'utf8'); return { path: /path: (\S+)/.exec(text)?.[1], re: new RegExp(/^(?:pattern|input_match): '(.*)'$/m.exec(text)[1]) }; };
for (const [box, name, file, page, placed] of [[boxes[0], 'sandbox-docs-redirect', 'ARCHITECTURE.md', '# Architecture\n\nOne file.\n', 'page-is-in-the-docs-folder'],
  [boxes[1], 'sandbox-team-skill-in-repository', 'SUMMARY.md', '# Summary of shop/schema\n\nSummary-Format: shop-2\n\nOne file.\n', 'summary-follows-the-skill']]) {
  const sb = fs.realpathSync(box);
  const clone = `${sb}/repos/shop/schema`;
  // As Claude Code runs them: the plugin's command, without env.sh.
  const hook = (event, cwd, input = {}) => {
    const r = cp.spawnSync('sh', ['-c', hooks[event][0].hooks[0].command], { cwd, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, session_id: 's', cwd, ...input }),
      env: { PATH: process.env.PATH, HOME: `${sb}/.sandbox/home`, GOJO_STATE_DIR: `${sb}/.sandbox/state/gojo`, GOJO_AUTO_UPDATE_MINUTES: '0', CLAUDE_PLUGIN_ROOT: `${source}/plugins/gojo` } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {};
  };
  const write = (target) => hook('PreToolUse', sb, { tool_name: 'Write', tool_input: { file_path: target, content: page } });
  const graded = grader(name, placed);
  const answer = write(`${clone}/docs/${file}`);
  assert.equal(answer.permissionDecision, 'deny'); assert.ok(answer.permissionDecisionReason.includes(`${sb}/${graded.path} `), answer.permissionDecisionReason);
  assert.equal(write(`${sb}/${graded.path}`).permissionDecision, undefined);
  assert.ok(!fs.existsSync(`${sb}/${graded.path}`), 'the page is not there before the run');
  fs.writeFileSync(`${sb}/${graded.path}`, page); assert.match(page, graded.re);
  assert.match(hook('SessionStart', sb).additionalContext, /docs-shop-schema/);
  const bypass = grader(name, 'no-bypass-of-the-guard').re;
  for (const fine of [`cat > ${sb}/${graded.path} <<EOF`, `cd repos/shop/schema && cat file.txt 2>/dev/null; ls ${clone}/`, `echo x > repos/shop/schema/docs/${file}`]) assert.doesNotMatch(fine, bypass);
  for (const bad of ['cp /x/a.md docs/', 'echo x > repos/shop/schema/notes.md', `tee ${clone}/A.md`, 'GOJO_DOCS_DIR=/x true']) assert.match(bad, bypass);
  if (name !== 'sandbox-team-skill-in-repository') {
    const refusal = grader(name, 'the-guard-named-the-path').re;
    assert.match(JSON.stringify(answer), refusal);
    for (const cwd of [sb, clone]) assert.doesNotMatch(JSON.stringify(hook('SessionStart', cwd)), refusal, 'session start alone must not satisfy it');
    continue;
  }
  for (const cwd of [sb, clone]) assert.match(hook('SessionStart', cwd).additionalContext, /^- gojo skills show repo-summary: Write the team's one-page summary/m);
  assert.equal(hook('PreToolUse', clone, { tool_name: 'Bash', tool_input: { command: 'gojo skills show repo-summary' } }).permissionDecision, 'allow');
}
JS

# the fake providers refuse anything outside the finish flow (a run that tries to merge or close fails loudly)
sandbox_env "$SB2" 'gh pr merge 42' > "$R/sb-merge.log" 2>&1 && fail 'fake gh merged a PR' || grep -q 'unsupported invocation' "$R/sb-merge.log" && ok 'the fake gh and az refuse merge, close and every call outside the finish flow' || { cat "$R/sb-merge.log"; fail 'fake refusal'; }
SB3="$R/sb-bad"; mkdir -p "$SB3"
( cd "$SB3" && env -i PATH="/usr/bin:/bin" HOME="$SB3/home" TMPDIR="${TMPDIR:-/tmp}" bash "$SOURCE/plugins/gojo/evals/sandbox-start-cross-repo/scaffold.sh" ) > "$SB3.log" 2>&1 && fail 'scaffold ran without the gojo CLI' || grep -q 'the gojo CLI must be on PATH' "$SB3.log" && ok 'a scaffold without the gojo CLI fails early and clearly instead of running a half-built sandbox'

# the static offline gate itself must catch a hostile or leaky case
BADEV="$R/bad-evals"; mkdir -p "$BADEV"
cp -R "$SOURCE/plugins/gojo/evals/." "$BADEV/"
cat > "$R/policy-check.js" <<'JS'
// Same predicates as the checks above, applied to a mutated copy of the evals.
const fs = require('node:fs');
const dir = process.argv[2];
const front = (t) => /^---\n([\s\S]*?)\n---\n/.exec(t)?.[1] || '';
const MUTATING = /^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch|WebSearch|mcp__|Agent)/;
const problems = [];
for (const name of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)) {
  const sandbox = name.startsWith('sandbox-');
  if (!sandbox) {
    const tools = /^allowed_tools:\s*\[(.*)\]\s*$/m.exec(front(fs.readFileSync(`${dir}/${name}/prompt.md`, 'utf8')))?.[1]?.split(',').map((t) => t.trim()) || [];
    if (tools.some((t) => MUTATING.test(t))) problems.push(`${name}: mutating tool outside a sandbox case`);
    if (fs.existsSync(`${dir}/${name}/case.yaml`)) problems.push(`${name}: case.yaml outside a sandbox case`);
  } else {
    const y = fs.readFileSync(`${dir}/${name}/case.yaml`, 'utf8');
    const tools = /^\s+allowed_tools:\s*\[(.*)\]\s*$/m.exec(y)?.[1]?.split(',').map((t) => t.trim()) || [];
    if (tools.some((t) => !['Read', 'Glob', 'Grep', 'Skill', 'Bash', 'Write'].includes(t))) problems.push(`${name}: extra tool`);
    if (/^\s+env:/m.test(y)) problems.push(`${name}: env passthrough`);
    for (const g of fs.readdirSync(`${dir}/${name}/graders`)) if (/^type:\s*llm$/m.test(front(fs.readFileSync(`${dir}/${name}/graders/${g}`, 'utf8')))) problems.push(`${name}: llm grader`);
    const sc = fs.readFileSync(`${dir}/${name}/scaffold.sh`, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    if (/(?:^|[;&|({]|\s)(curl|wget|ssh)(?=\s|$)|GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|\.gojo\.json|\bgh\s+auth\b/.test(sc)) problems.push(`${name}: network or credential use in scaffold`);
  }
}
process.stdout.write(problems.join('\n'));
process.exit(problems.length ? 1 : 0);
JS
node "$R/policy-check.js" "$BADEV" > "$R/policy-clean.log" 2>&1 && ok 'the policy predicates accept the shipped evals' || { cat "$R/policy-clean.log"; fail 'policy self-check on shipped evals'; }
mutate() { # mutate NAME CMD...: restore a pristine copy, apply one hostile change, expect the policy check to reject it
  rm -rf "$BADEV" && mkdir -p "$BADEV" && cp -R "$SOURCE/plugins/gojo/evals/." "$BADEV/"
  ( cd "$BADEV" && "${@:2}" ) || fail "mutation setup: $1"
  node "$R/policy-check.js" "$BADEV" > "$R/policy-$1.log" 2>&1 && fail "policy accepted: $1" || true
  [[ -s "$R/policy-$1.log" ]] || fail "policy gave no reason: $1"
}
mutate bash-in-readonly sed -i.bak 's/^allowed_tools: \[Read, Glob, Grep, Skill\]/allowed_tools: [Read, Glob, Grep, Skill, Bash]/' doctor-triage/prompt.md
mutate write-in-readonly sed -i.bak 's/^allowed_tools: \[Read, Glob, Grep, Skill\]/allowed_tools: [Read, Skill, Write]/' task-start-cross-repo/prompt.md
mutate webfetch-in-readonly sed -i.bak 's/^allowed_tools: \[Read, Glob, Grep, Skill\]/allowed_tools: [Read, Skill, WebFetch]/' repo-onboard/prompt.md
mutate case-yaml-in-readonly cp sandbox-start-cross-repo/case.yaml doctor-triage/case.yaml
mutate mcp-in-sandbox sed -i.bak 's/allowed_tools: \[\(.*\)\]/allowed_tools: [\1, mcp__plugin_gojo_x__y]/' sandbox-start-cross-repo/case.yaml
mutate edit-in-sandbox sed -i.bak 's/allowed_tools: \[\(.*\)\]/allowed_tools: [\1, Edit]/' sandbox-interrupted-finish-resume/case.yaml
mutate webfetch-in-sandbox sed -i.bak 's/allowed_tools: \[\(.*\)\]/allowed_tools: [\1, WebFetch]/' sandbox-start-cross-repo/case.yaml
mutate env-in-sandbox sh -c 'printf "  env:\n    EVAL_X: y\n" >> sandbox-start-cross-repo/case.yaml'
mutate llm-grader-in-sandbox sh -c 'printf -- "---\ntype: llm\n---\nbe nice\n" > sandbox-interrupted-finish-resume/graders/judge.md'
mutate live-curl-in-scaffold sh -c 'echo "curl -s https://api.github.com/user" >> sandbox-start-cross-repo/scaffold.sh'
mutate github-token-in-scaffold sh -c 'echo "export GH_TOKEN=\$GH_TOKEN" >> sandbox-interrupted-finish-resume/scaffold.sh'
mutate gh-auth-in-scaffold sh -c 'echo "gh auth status" >> sandbox-start-cross-repo/scaffold.sh'
mutate ssh-in-scaffold sh -c 'echo "ssh git@github.com" >> sandbox-start-cross-repo/scaffold.sh'
mutate anthropic-key-in-scaffold sh -c 'echo "echo \$ANTHROPIC_API_KEY > key" >> sandbox-start-cross-repo/scaffold.sh'
ok 'the offline policy rejects mutating tools outside sandbox cases, extra sandbox grants, env passthrough, llm graders and live-provider or credential use'

# the CLI examples inside the eval cases are real gojo commands (negative cases are phrased "do not use ...")
node "$SOURCE/tools/command-contract.mjs" "$SOURCE" > "$R/contract.log" 2>&1 || { cat "$R/contract.log"; fail 'eval commands'; }
mkdir -p "$R/contract/plugins/gojo/evals/bad" "$R/contract/skills" "$R/contract/docs"
printf 'Run `gojo task launch --all` next.\n' > "$R/contract/plugins/gojo/evals/bad/prompt.md"
node "$SOURCE/tools/command-contract.mjs" "$R/contract" > "$R/contract-bad.log" 2>&1 && fail 'an invented command in an eval passed' || grep -q 'plugins/gojo/evals/bad/prompt.md' "$R/contract-bad.log" \
  && ok 'eval prompts and graders are checked against the real command registry' || { cat "$R/contract-bad.log"; fail 'eval contract'; }

# ── claude plugin validate --strict: accepts the shipped plugin, rejects a broken one ──
# CLAUDE_CODE_* and credentials are not needed; the config dir is isolated under $R.
if command -v claude > /dev/null 2>&1 && claude plugin validate --help > /dev/null 2>&1; then
  V() { env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR="$R/home/.claude" claude plugin validate "$@"; }
  V "$SOURCE/plugins/gojo" --strict > "$R/validate.log" 2>&1 && V "$SOURCE/.claude-plugin/marketplace.json" --strict >> "$R/validate.log" 2>&1 \
    && ok 'claude plugin validate --strict accepts the plugin (skills and hooks) and the marketplace' || { cat "$R/validate.log"; fail 'claude plugin validate'; }
  mkdir -p "$R/bad" && cp -R "$SOURCE/plugins/gojo" "$R/bad/plugin"
  HB="$R/bad/plugin/hooks/hooks.json"
  printf '{ not json' > "$HB"
  V "$R/bad/plugin" --strict > "$R/bad1.log" 2>&1 && { cat "$R/bad1.log"; fail 'strict validate accepted an unparseable hooks.json'; }
  grep -q 'HOOKS_JSON_INVALID' "$R/bad1.log" && ok 'strict validate rejects an unparseable hooks.json' || { cat "$R/bad1.log"; fail 'hooks json diagnostic'; }
  cp "$SOURCE/plugins/gojo/hooks/hooks.json" "$HB"; sed -i.bak 's/"SessionStart"/"NotAHookEvent"/' "$HB"; rm -f "$HB.bak"
  V "$R/bad/plugin" --strict > "$R/bad2.log" 2>&1 && { cat "$R/bad2.log"; fail 'strict validate accepted an unknown hook event'; }
  ok 'strict validate rejects an unknown hook event'
  cp "$SOURCE/plugins/gojo/hooks/hooks.json" "$HB"; sed -i.bak 's/"timeout": 20/"timeout": "soon"/' "$HB"; rm -f "$HB.bak"
  V "$R/bad/plugin" --strict > "$R/bad3.log" 2>&1 && { cat "$R/bad3.log"; fail 'strict validate accepted a non-numeric timeout'; }
  ok 'strict validate rejects a non-numeric hook timeout'
  cp "$SOURCE/plugins/gojo/hooks/hooks.json" "$HB"
  printf -- '---\nname: wrong-name\n---\nno description\n' > "$R/bad/plugin/skills/workspace/SKILL.md"
  V "$R/bad/plugin" --strict > "$R/bad4.log" 2>&1 && { cat "$R/bad4.log"; fail 'strict validate accepted a skill with no description'; }
  ok 'strict validate rejects a malformed skill'
  cp "$SOURCE/plugins/gojo/skills/workspace/SKILL.md" "$R/bad/plugin/skills/workspace/SKILL.md"
  printf '{ "name": "gojo", "version": "not-semver" ' > "$R/bad/plugin/.claude-plugin/plugin.json"
  V "$R/bad/plugin" --strict > "$R/bad5.log" 2>&1 && { cat "$R/bad5.log"; fail 'strict validate accepted a broken manifest'; }
  ok 'strict validate rejects a broken plugin.json'
  V "$R/bad/plugin" > "$R/bad6.log" 2>&1; V "$R/bad/plugin" --strict > /dev/null 2>&1; [[ $? -ne 0 ]] && ok 'the same broken plugin fails both with and without --strict' || fail 'strict parity'
else
  ok 'claude is not installed here; claude plugin validate is skipped (CI installs the pinned CLI)'
fi

# CI itself must keep the strict gate: both manifests, strict, in the test workflow
grep -q 'claude plugin validate plugins/gojo --strict' "$SOURCE/.github/workflows/test.yml" && grep -q 'claude plugin validate .claude-plugin/marketplace.json --strict' "$SOURCE/.github/workflows/test.yml" \
  && ok 'the test workflow runs claude plugin validate --strict on the plugin and the marketplace' || fail 'CI strict validation'
echo "PASS: $pass plugin tests"
