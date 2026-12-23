#!/bin/bash
# Skills, docs and generated agent guidance must name commands this CLI really
# accepts. Also cover the semantic boundary between gojo start records and the
# legacy task tiers, which a syntax-only check cannot catch.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-contract.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-contract.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
cd "$SOURCE" || exit 1
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }

node tools/command-contract.mjs "$SOURCE" > "$R/repo.out" 2> "$R/repo.err" \
  && ok "$(cat "$R/repo.out")" || { cat "$R/repo.err"; fail 'repository command contract'; }

node --input-type=module - "$SOURCE" "$R" <<'JS' || fail 'command contract fixtures'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [source, temp] = process.argv.slice(2);
const { checkMarkdown, checkShell, documentedFlags } = await import(pathToFileURL(path.join(source, 'tools/command-contract.mjs')).href);
const { findCommand } = await import(pathToFileURL(path.join(source, 'src/commands/registry.mjs')).href);
const { resolveTaskBranch } = await import(pathToFileURL(path.join(source, 'src/worktrees/paths.mjs')).href);

const valid = [
  'gojo status --json',
  'gojo start ADO-1234 --repos shop/schema,shop/api',
  'gojo finish ADO-1234 --json',
  'cd "$(gojo worktree path shop api fix-login)" && gojo foreach --task fix-login -- git status --short',
  'gojo worktree context-path shop schema fix-login',
  'gojo task save && gojo task land',
  'gojo worktree whoami [--json|--shell]',
  'gojo mcp import --from <file> [--overwrite]',
];
for (const command of valid) assert.deepEqual(checkShell(command).problems, [], command);
console.log('ok 2 - valid commands, alternatives, placeholders, && and $(...) pass');

const invalid = new Map([
  ['gojo status ADO-1234 --json', 'unexpected argument'],
  ['gojo worktree context-path shop/schema fix-login', 'missing required argument'],
  ['gojo ship-it ADO-1234', 'unknown command'],
  ['gojo start ADO-1234 --task 12', 'unknown option'],
  ['gojo worktree create shop api fix-login --made-up', 'unknown option'],
]);
for (const [command, expected] of invalid) {
  const result = checkShell(command);
  assert.equal(result.commands, 1, command);
  assert.ok(result.problems.some((p) => p.includes(expected)), `${command}: ${result.problems}`);
}
console.log('ok 3 - unknown commands/options, old status syntax and wrong context-path arity fail');

const markdown = checkMarkdown('```bash\ngojo status --json\n```\n\n`gojo status ADO-1234 --json`\n', { file: 'fixture.md' });
assert.equal(markdown.commands, 2);
assert.equal(markdown.problems.length, 1);
assert.match(markdown.problems[0], /^fixture.md:5:/);
const prose = checkMarkdown('`gojo mcp clients status` is rejected; a future command could be `gojo technique create <name>`.');
assert.deepEqual(prose.problems, []);
const inline = checkMarkdown('Use `gojo worktree context-path shop/schema fix-login`, then edit.');
assert.ok(inline.problems.some((p) => p.includes('missing required argument')));
assert.deepEqual(checkMarkdown('`gojo profile validate` checks the manifest.').problems, []);
assert.equal(documentedFlags(findCommand('start')).get('--repos'), true);
assert.equal(documentedFlags(findCommand('start')).get('--json'), false);
console.log('ok 4 - Markdown locations, intentional rejections and documented flag values');

const finish = fs.readFileSync(path.join(source, 'skills/gojo-task-finish/SKILL.md'), 'utf8');
const active = finish.split('### For a `tasks.active` record')[1]?.split('### For a `tasks.legacy` record')[0] || '';
assert.ok(active.includes('gojo finish <id> --cleanup'));
assert.ok(!/worktree remove[^\n]*--force/.test(active.replace(/Do not use `gojo worktree remove --force`/, '')), 'new task cleanup must not suggest force removal');
assert.ok(!/gojo task (?:status|note|done)/.test(active), 'new task cleanup must not use legacy commands');
const legacy = finish.split('### For a `tasks.legacy` record')[1] || '';
assert.ok(legacy.includes('gojo task done <id> --cleanup'));
console.log('ok 5 - finish guidance separates tasks.active cleanup from tasks.legacy commands');

const ws = fs.mkdtempSync(path.join(temp, 'workspace-'));
const dir = path.join(ws, '.gojo', 'context', 'tasks');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'ADO-1234.json'), JSON.stringify({
  schema: 1, id: 'ADO-1234', slug: 'ADO-1234', branch: 'fix-login', status: 'active', repos: [],
}));
const resolved = await resolveTaskBranch({ workspacePath: ws }, 'ADO-1234');
assert.equal(resolved.branch, 'fix-login');
assert.equal(resolved.task.id, 'ADO-1234');
console.log('ok 6 - a real gojo start task id resolves to its recorded branch for foreach');
JS

pass=6

node tools/cli-docs.mjs --check && ok '7 generated CLI docs are current' || fail 'generated CLI docs'

node gojo.mjs status unexpected --json > "$R/stray.out" 2>&1 && fail 'stray status argument accepted' || true
grep -q "unexpected argument 'unexpected' for gojo status" "$R/stray.out" \
  && ok '8 the production CLI still rejects stray status arguments with the shared arity helper' || { cat "$R/stray.out"; fail 'production arity'; }

node gojo.mjs build > "$R/unknown.out" 2>&1 && fail 'unknown build command accepted' || true
grep -q 'unknown command: build' "$R/unknown.out" \
  && ok '9 unknown top-level commands still reach the dispatcher error' || { cat "$R/unknown.out"; fail 'unknown command error'; }

echo "PASS: $pass command-contract tests"
