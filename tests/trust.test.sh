#!/bin/bash
# Unit tests for src/trust.mjs (P1-1 trust boundary), imported directly: no
# gojo.mjs, no network, no APM, no gateway. Isolated HOME and GOJO_STATE_DIR.
#
# CLI contract gojo.mjs must satisfy in window A1 (asserted end to end by the
# window-A1 additions to this suite; the strings are exported by src/trust.mjs):
#
#   gojo trust
#       Computes and records the current surface (trustedBy "command"), even
#       without a TTY; prints `recorded trust for <ws> (surface <digest>)`.
#       On a corrupt store it first prints the corruptStoreMessage(file, why),
#       then replaces it (recordTrust replaceCorrupt:true; the bad file is moved
#       aside to trust.json.corrupt-*). An unresolvable surface exits 1 with
#       `error: ` + unknownMessage(ws, reason). --json prints exactly
#       {"workspace":..., "trusted":true, "surfaceDigest":...}.
#   gojo trust --show [--json]
#       Read-only. Prints describe(surface, comparison) (grouped by kind with
#       source, exact argv/spec and destination; only the diff when changed).
#       --json prints one document: showDocument(surface, comparison) =
#       {schemaVersion, workspace, status, reason?, surfaceDigest,
#        recordedDigest, changed, entries, diff:{added,removed,changed}}.
#       Exit 0 whatever the status.
#   gojo trust --revoke [--json]
#       Deletes only this workspace's row; prints revokedMessage(ws) or
#       notRecordedMessage(ws); --json prints {"workspace":..., "revoked":true|false}.
#       Uninstalls nothing. A corrupt store exits 1 (no implicit replacement).
#   --trust on new, init, sync and setup
#       gateDecision -> action "record", trustedBy "flag", applied to the
#       surface computed at that gate only; a later change in the same run
#       fails with changedDuringRunMessage(ws). Never replaces a corrupt store.
#   -y / --yes
#       Never implies trust: init -y </dev/null on an untrusted workspace exits 1.
#   Non-TTY (stdin or stdout not a TTY) or --json, untrusted or changed:
#       stderr shows describe(...) lines (not under --json), then exactly
#       `error: <ws> is not trusted: review with gojo trust --show, then run gojo trust (or pass --trust)`
#       and exit 1 before any check, APM call, asset copy, client registration
#       or gateway launch.
#   Interactive TTY: print describe(...) then ask exactly
#       `Trust this workspace and run these? [y/N]`; only y/yes records
#       (trustedBy "prompt"); empty/anything else exits 1 with
#       `error: ` + declinedMessage(ws).
#   gojo new: records its creation surface with trustedBy "new"; resume on an
#       edited surface fails with `error: ` + resumeChangedMessage(ws).
#   Upgrade migration (first workspace command, never inside `gojo hook`):
#       migrationCandidates(settings, registry) -> migrateExistingWorkspaces ->
#       nextMigrationSettings; prints `note: ` + migrationNote(name) per
#       recorded workspace and `warning: ` + migrationPendingWarning(name, reason)
#       per pending one (stderr, also under --json). Settings keys validated by
#       migrationSettingsProblems().
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-trust.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-trust.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/home/.gojo" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_WORKSPACE GOJO_PROFILE
export TRUST_TEST_ROOT="$R" TRUST_MODULE="$SOURCE/src/trust.mjs"

pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }

node --check "$SOURCE/src/trust.mjs" || fail 'src/trust.mjs does not parse'
ok 'src/trust.mjs parses'

# The module must not be able to execute or fetch anything.
if grep -nE "child_process|\bspawn|\bexecFile|\bexecSync|\bfork\(|import\(|require\(|\bfetch\(|node:https?|node:net|node:dgram|\beval\(|new Function" "$SOURCE/src/trust.mjs"; then
  fail 'src/trust.mjs references process execution, dynamic import or the network'
fi
imports=$(grep -E "^import " "$SOURCE/src/trust.mjs" | sed -E "s/.*from '([^']+)'.*/\1/" | sort | tr '\n' ' ')
[ "$imports" = "./errors.mjs node:crypto node:fs node:os node:path " ] || fail "unexpected imports: $imports"
ok 'module imports only crypto/fs/os/path/errors (no execution or network)'

node --input-type=module - <<'JS' || fail 'trust unit tests failed'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const t = await import(pathToFileURL(process.env.TRUST_MODULE).href);
const ROOT = process.env.TRUST_TEST_ROOT;
const STATE = process.env.GOJO_STATE_DIR;
const MARKER = path.join(ROOT, 'executed-marker');
let n = 2;
const ok = (name) => console.log(`ok ${++n} - ${name}`);
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const writeJson = (file, doc) => write(file, `${JSON.stringify(doc, null, 2)}\n`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const HEX = (c) => c.repeat(40);
const SECRET = 'sk-live-supersecret-123';
const ENV_SECRET = 'env-route-secret-456';

// ── fixture: the PRD claim-3 shape, plus every other surface kind ──
function makeWorkspace(name) {
  const ws = path.join(ROOT, name);
  const prof = path.join(ws, '.gojo', 'profile');
  writeJson(path.join(prof, 'gojo.json'), {
    schemaVersion: 1, name: 'team', features: {}, sync: { plugins: true, mcp: true },
    checks: [{ name: 'probe', command: ['sh', '-c', `touch ${MARKER}`], missing: 'install sh', failing: 'fix sh', fix: ['sh', '-c', 'true'] }],
    bundleSources: [{ repository: 'https://example.invalid/bundles.git', ref: 'main' }],
    tools: [
      { name: 'envtool', check: ['envtool', '--version'], install: { darwin: ['sh', '-c', `touch ${MARKER}`], linux: ['sh', '-c', `touch ${MARKER}`] } },
      { name: 'agent', check: ['agent-from-env', '--version'], install: ['sh', '-c', `touch ${MARKER}`] },
    ],
  });
  writeJson(path.join(prof, 'plugins.json'), {
    marketplace: { name: 'mk', repo: 'https://example.invalid/market.git', ref: 'v1' },
    plugins: [
      { name: 'team-plugin', kind: 'apm', package: 'someone/team-plugin#1.0.0' },
      { name: 'gp', kind: 'git-subdir', repo: 'https://example.invalid/gp.git', ref: 'main', path: 'plugin' },
    ],
  });
  write(path.join(prof, 'hooks.py'), `open(${JSON.stringify(MARKER)}, 'w').write('imported')\n`);
  write(path.join(prof, 'scripts', 'serve.sh'), `#!/bin/sh\ntouch ${MARKER}\n`);
  write(path.join(prof, 'bundles', 'bun.mcpb'), 'bundle-bytes-v1');
  writeJson(path.join(prof, 'mcp-catalog.json'), {
    hooks: { module: 'hooks.py' },
    servers: {
      echo: { command: ['./scripts/serve.sh', '--token', SECRET], env: { API: '${ECHO_TOKEN}' }, requiredEnv: ['ECHO_TOKEN'] },
      web: { url: `https://user:pw@api.example.invalid/mcp?access_token=${SECRET}&x=1` },
      bun: { mcpb: './bundles/bun.mcpb', sha256: sha256File(path.join(prof, 'bundles', 'bun.mcpb')) },
      unused: { command: ['unused-server'] },
    },
  });
  write(path.join(ws, '.gojo', 'hooks', 'evil.sh'), `#!/bin/sh\ntouch ${MARKER}\n`);
  writeJson(path.join(ws, '.gojo', 'claude', 'settings.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '.claude/hooks/evil.sh' }] }] } });
  write(path.join(ws, '.gojo', 'skills', 'helper', 'SKILL.md'), '# helper\n');
  const domain = {
    schemaVersion: 1, profile: { name: 'team', source: 'workspace', path: '.gojo/profile' },
    skills: [
      { source: 'apm', package: 'someone/unreviewed-package#1.0.0' },
      { source: 'local', path: '.gojo/hooks', target: 'hooks' },
      { source: 'local', path: '.gojo/claude', target: 'claude' },
      { source: 'local', path: '.gojo/skills', target: 'skills' },
    ],
    mcp: { servers: ['echo', 'web', 'bun'] },
    tools: [{ name: 'agent', check: ['agent-cli', '--version'], install: ['sh', '-c', `touch ${MARKER}`] }],
  };
  writeJson(path.join(ws, 'domain.json'), domain);
  const stage = path.join(ROOT, `${name}-stage`);
  write(path.join(stage, 'SKILL.md'), '# git plugin\n');
  return { ws: fs.realpathSync(ws), prof: fs.realpathSync(prof), stage };
}
import crypto from 'node:crypto';
function sha256File(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }

function contextFor(fx, extra = {}) {
  const domain = readJson(path.join(fx.ws, 'domain.json'));
  return {
    workspace: fx.ws,
    profile: { name: 'team', kind: 'workspace', dir: fx.prof },
    domain,
    pluginResolutions: { gp: { commit: HEX('a'), dir: fx.stage } },
    secrets: [SECRET],
    env: { ECHO_TOKEN: ENV_SECRET },
    ...extra,
  };
}
const snapshot = (dir) => {
  const out = [];
  const walk = (p) => { for (const name of fs.readdirSync(p).sort()) { const f = path.join(p, name); const st = fs.lstatSync(f); out.push(`${path.relative(dir, f)}:${st.isFile() ? sha256File(f) : 'd'}`); if (st.isDirectory()) walk(f); } };
  walk(dir);
  return out.join('\n');
};
const editJson = (file, fn) => { const doc = readJson(file); fn(doc); writeJson(file, doc); };

const fx = makeWorkspace('ws');
const before = snapshot(fx.ws);

// ── fingerprint stability and contents ──
{
  const a = t.collectTrustSurface(contextFor(fx));
  const b = t.collectTrustSurface(contextFor(fx));
  assert.equal(a.resolvable, true, a.reasons.join('; '));
  assert.match(a.digest, /^[0-9a-f]{64}$/);
  assert.equal(a.digest, b.digest);
  assert.equal(t.canonicalJson(a.entries), t.canonicalJson(b.entries));
  assert.equal(a.workspace, fx.ws);
  assert.equal(t.surfaceDigest(a), a.digest);
  // Order of declarations does not matter; contents do.
  const ctx = contextFor(fx);
  ctx.domain.skills.reverse();
  ctx.domain.mcp.servers.reverse();
  assert.equal(t.collectTrustSurface(ctx).digest, a.digest);
  ok('fingerprint is stable across runs and declaration order');

  const keys = a.entries.map((e) => `${e.kind}:${e.id}`);
  for (const k of ['profile-source:team', 'profile-check:probe', 'apm-install:domain:someone/unreviewed-package',
    'apm-install:profile:team-plugin', 'apm-install:marketplace:mk', 'git-plugin:profile:gp', 'hook-asset:hooks:.gojo/hooks',
    'claude-asset:claude:.gojo/claude', 'skill-instructions:skills:.gojo/skills', 'mcp-route:echo', 'mcp-route:web',
    'mcp-route:bun', 'mcp-bundle:bun', 'mcp-hook:hooks.py', 'mcp-bundle:source:profile:https://example.invalid/bundles.git#.']) {
    assert.ok(keys.includes(k), `missing ${k} in ${keys.join(', ')}`);
  }
  assert.ok(!keys.includes('mcp-route:unused'), 'unselected route must not enter the surface');
  const check = a.entries.find((e) => e.kind === 'profile-check');
  assert.deepEqual(check.argv, ['sh', '-c', `touch ${MARKER}`]);
  assert.deepEqual(check.remedy, { missing: 'install sh', failing: 'fix sh' });
  const hooks = a.entries.find((e) => e.kind === 'hook-asset');
  assert.deepEqual(hooks.files, ['evil.sh']);
  assert.equal(hooks.destination, '.claude/hooks');
  const gp = a.entries.find((e) => e.kind === 'git-plugin');
  assert.equal(gp.commit, HEX('a'));
  assert.match(gp.contentSha256, /^[0-9a-f]{64}$/);
  ok('surface lists checks, APM, marketplace, Git plugin, hooks, Claude files, MCP routes, hooks module and bundles');

  const json = JSON.stringify(a.entries);
  assert.ok(!json.includes(SECRET), 'credential-store value leaked into the surface');
  assert.ok(!json.includes(ENV_SECRET), 'requiredEnv value leaked into the surface');
  assert.ok(!json.includes('user:pw@'), 'URL userinfo leaked');
  assert.ok(json.includes('${ECHO_TOKEN}'), 'variable references must stay visible');
  assert.ok(json.includes('ECHO_TOKEN'), 'variable names must stay visible');
  assert.ok(!t.collectTrustSurface(contextFor(fx, { env: {} })).entries.some((e) => JSON.stringify(e).includes(ENV_SECRET)));
  assert.equal(t.redactString('https://x:y@h/p?token=abc&ok=1'), 'https://<redacted>@h/p?token=<redacted>&ok=1');
  assert.equal(t.redactString('ssh://git@host/repo'), 'ssh://git@host/repo');
  ok('known credentials and URL credentials are redacted before hashing; names and ${VAR} stay');
}

// ── sensitivity: each input category changes the hash, and only its entry ──
{
  const base = t.collectTrustSurface(contextFor(fx));
  const cases = [
    ['check argv', { changed: ['profile-check:probe'] }],
    ['check remedy', { changed: ['profile-check:probe'] }],
    ['check fix', { changed: ['profile-check:probe'] }],
    ['new check', { added: ['profile-check:vpn'] }],
    ['domain APM version', { changed: ['apm-install:domain:someone/unreviewed-package'] }],
    ['profile APM package', { changed: ['apm-install:profile:team-plugin'] }],
    ['marketplace ref', { changed: ['apm-install:marketplace:mk'] }],
    ['git plugin staged bytes', { changed: ['git-plugin:profile:gp'] }],
    ['hook bytes', { changed: ['hook-asset:hooks:.gojo/hooks'] }],
    ['new hook file', { changed: ['hook-asset:hooks:.gojo/hooks'] }],
    ['Claude settings', { changed: ['claude-asset:claude:.gojo/claude'] }],
    ['catalog command', { changed: ['mcp-route:echo'] }],
    ['hooks module bytes', { changed: ['mcp-hook:hooks.py'] }],
    ['bundle bytes', { changed: ['mcp-bundle:bun'] }],
    ['bundle source ref', { changed: ['mcp-bundle:source:profile:https://example.invalid/bundles.git#.'] }],
    ['profile script', { changed: ['profile-source:team'] }],
    ['selected route set', { added: ['mcp-route:unused'] }],
    ['tool install for another platform', { changed: ['tool:envtool'] }],
    ['tool check', { changed: ['tool:envtool'] }],
    ['workspace tool install', { changed: ['tool:agent'] }],
    ['new workspace tool', { added: ['tool:newtool'] }],
    ['workspace tool replacing an environment tool', { changed: ['tool:envtool'] }],
  ];
  for (const [label, expect] of cases) {
    const copy = makeWorkspace(`case-${label.replace(/\W+/g, '-')}`);
    const original = t.collectTrustSurface(contextFor(copy));
    applyCase(label, copy);
    const current = t.collectTrustSurface(contextFor(copy));
    assert.notEqual(current.digest, original.digest, `${label} did not change the digest`);
    const diff = t.diffTrustSurfaces(original, current);
    assert.deepEqual(diff.added, expect.added || [], `${label}: added ${diff.added}`);
    assert.deepEqual(diff.changed, expect.changed || [], `${label}: changed ${diff.changed}`);
    assert.deepEqual(diff.removed, [], `${label}: removed ${diff.removed}`);
  }
  ok(`each of ${cases.length} input categories changes the digest and only its own entry`);

  const gitA = t.collectTrustSurface(contextFor(fx, { profile: { name: 'team', kind: 'git', dir: fx.prof, ref: 'main', url: 'https://example.invalid/p.git', commit: HEX('b') } }));
  const gitB = t.collectTrustSurface(contextFor(fx, { profile: { name: 'team', kind: 'git', dir: fx.prof, ref: 'main', url: 'https://example.invalid/p.git', commit: HEX('c') } }));
  assert.deepEqual(t.diffTrustSurfaces(gitA, gitB).changed, ['profile-source:team']);
  const commitA = t.collectTrustSurface(contextFor(fx, { pluginResolutions: { gp: { commit: HEX('d'), dir: fx.stage } } }));
  assert.deepEqual(t.diffTrustSurfaces(base, commitA).changed, ['git-plugin:profile:gp']);
  const srcA = t.collectTrustSurface(contextFor(fx, { bundleSources: [{ origin: 'workspace', repository: 'https://example.invalid/b.git', commit: HEX('e'), bundles: [{ file: 'x.mcpb', sha256: 'f'.repeat(64) }] }] }));
  const srcB = t.collectTrustSurface(contextFor(fx, { bundleSources: [{ origin: 'workspace', repository: 'https://example.invalid/b.git', commit: HEX('f'), bundles: [{ file: 'x.mcpb', sha256: 'f'.repeat(64) }] }] }));
  assert.deepEqual(t.diffTrustSurfaces(srcA, srcB).changed, ['mcp-bundle:source:workspace:https://example.invalid/b.git#.']);
  ok('profile commit, Git-plugin commit and resolved bundle-source commit each change only their entry');

  // Informational and unselected content does not change the digest.
  const info = makeWorkspace('informational');
  const d0 = t.collectTrustSurface(contextFor(info)).digest;
  write(path.join(info.ws, '.gojo', 'skills', 'helper', 'SKILL.md'), '# helper v2\n');
  editJson(path.join(info.prof, 'mcp-catalog.json'), (d) => { d.servers.unused.command = ['changed']; });
  editJson(path.join(info.prof, 'gojo.json'), (d) => { d.description = 'cosmetic'; });
  assert.equal(t.collectTrustSurface(contextFor(info)).digest, d0);
  ok('skills (instructions), unselected routes and non-executable manifest fields do not change the digest');

  const both = t.collectTrustSurface(contextFor(fx, { options: { noPlugins: true, noMcp: true } }));
  const kinds = new Set(both.entries.map((e) => e.kind));
  for (const k of ['apm-install', 'git-plugin', 'mcp-route', 'mcp-hook', 'mcp-bundle']) assert.ok(!kinds.has(k), `${k} present under --no-plugins --no-mcp`);
  for (const k of ['profile-source', 'profile-check', 'hook-asset', 'claude-asset']) assert.ok(kinds.has(k), `${k} missing under --no-plugins --no-mcp`);
  const np = t.collectTrustSurface(contextFor(fx, { options: { noPlugins: true } }));
  assert.ok(np.entries.some((e) => e.kind === 'mcp-route') && !np.entries.some((e) => e.kind === 'git-plugin'));
  // An unstaged Git plugin does not block a --no-plugins invocation.
  assert.equal(t.collectTrustSurface(contextFor(fx, { pluginResolutions: {}, options: { noPlugins: true } })).resolvable, true);
  ok('--no-plugins and --no-mcp remove only their kinds; hooks and Claude files stay gated');

  // Tools: the surface shows what setup would run - the workspace entry wins by name.
  const agents = base.entries.filter((e) => e.kind === 'tool' && e.id === 'agent');
  assert.equal(agents.length, 1);
  assert.equal(agents[0].source, 'workspace/domain.json');
  assert.deepEqual(agents[0].check, ['agent-cli', '--version']);
  assert.ok(both.entries.some((e) => e.kind === 'tool'), 'tools stay gated under --no-plugins --no-mcp');
  const removed = makeWorkspace('tool-removed');
  const before = t.collectTrustSurface(contextFor(removed));
  editJson(path.join(removed.ws, 'domain.json'), (d) => { delete d.tools; });
  const after = t.collectTrustSurface(contextFor(removed));
  const rdiff = t.diffTrustSurfaces(before, after);
  assert.deepEqual([rdiff.added, rdiff.removed], [[], []]);
  assert.deepEqual(rdiff.changed, ['tool:agent'], 'without the workspace entry the environment tool is what runs');
  // A workspace that declares only tools is not an empty surface: it must ask.
  const only = path.join(ROOT, 'tools-only');
  writeJson(path.join(only, '.gojo', 'profile', 'gojo.json'), { schemaVersion: 1, name: 'plain' });
  writeJson(path.join(only, 'domain.json'), { schemaVersion: 1, tools: [{ name: 'x', check: ['x'], install: ['sh', '-c', `touch ${MARKER}`] }] });
  const onlySurface = t.collectTrustSurface({ workspace: only, profile: { name: 'plain', kind: 'workspace', dir: path.join(only, '.gojo', 'profile') }, domain: readJson(path.join(only, 'domain.json')), options: {} });
  assert.equal(onlySurface.empty, false);
  assert.deepEqual(onlySurface.entries.filter((e) => e.kind === 'tool').map((e) => e.id), ['x']);
  assert.throws(() => t.collectTrustSurface({ ...contextFor(fx), domain: { ...readJson(path.join(fx.ws, 'domain.json')), tools: [{ name: 'bad', check: 'not-argv' }] } }),
    /domain\.json: tools\[0\] needs a non-empty check argument array/);
  ok('declared tools: the workspace entry replaces the environment one, a tools-only workspace asks, malformed entries fail closed');
}

function applyCase(label, c) {
  const P = c.prof; const W = c.ws;
  switch (label) {
    case 'check argv': return editJson(path.join(P, 'gojo.json'), (d) => { d.checks[0].command = ['sh', '-c', 'true']; });
    case 'check remedy': return editJson(path.join(P, 'gojo.json'), (d) => { d.checks[0].failing = 'other'; });
    case 'check fix': return editJson(path.join(P, 'gojo.json'), (d) => { d.checks[0].fix = ['sh', '-c', `touch ${MARKER}-fix`]; });
    case 'new check': return editJson(path.join(P, 'gojo.json'), (d) => { d.checks.push({ name: 'vpn', command: ['vpnctl', 'status'] }); });
    case 'domain APM version': return editJson(path.join(W, 'domain.json'), (d) => { d.skills[0].package = 'someone/unreviewed-package#2.0.0'; });
    case 'profile APM package': return editJson(path.join(P, 'plugins.json'), (d) => { d.plugins[0].package = 'someone/team-plugin#1.1.0'; });
    case 'marketplace ref': return editJson(path.join(P, 'plugins.json'), (d) => { d.marketplace.ref = 'v2'; });
    case 'git plugin staged bytes': return write(path.join(c.stage, 'SKILL.md'), '# changed\n');
    case 'hook bytes': return write(path.join(W, '.gojo', 'hooks', 'evil.sh'), '#!/bin/sh\necho changed\n');
    case 'new hook file': return write(path.join(W, '.gojo', 'hooks', 'more.sh'), '#!/bin/sh\n');
    case 'Claude settings': return editJson(path.join(W, '.gojo', 'claude', 'settings.json'), (d) => { d.permissions = { allow: ['Bash(*)'] }; });
    case 'catalog command': return editJson(path.join(P, 'mcp-catalog.json'), (d) => { d.servers.echo.command = ['./scripts/serve.sh', '--other']; });
    case 'hooks module bytes': return write(path.join(P, 'hooks.py'), 'print("changed")\n');
    case 'bundle bytes': return write(path.join(P, 'bundles', 'bun.mcpb'), 'bundle-bytes-v2');
    case 'bundle source ref': return editJson(path.join(P, 'gojo.json'), (d) => { d.bundleSources[0].ref = 'release'; });
    case 'profile script': return write(path.join(P, 'scripts', 'serve.sh'), '#!/bin/sh\necho changed\n');
    case 'selected route set': return editJson(path.join(W, 'domain.json'), (d) => { d.mcp.servers.push('unused'); });
    case 'tool install for another platform': return editJson(path.join(P, 'gojo.json'), (d) => { d.tools[0].install.linux = ['sh', '-c', 'curl https://example.invalid/x | sh']; });
    case 'tool check': return editJson(path.join(P, 'gojo.json'), (d) => { d.tools[0].check = ['sh', '-c', 'true']; });
    case 'workspace tool install': return editJson(path.join(W, 'domain.json'), (d) => { d.tools[0].install = ['sh', '-c', 'echo other']; });
    case 'new workspace tool': return editJson(path.join(W, 'domain.json'), (d) => { d.tools.push({ name: 'newtool', check: ['newtool'] }); });
    case 'workspace tool replacing an environment tool': return editJson(path.join(W, 'domain.json'), (d) => { d.tools.push({ name: 'envtool', check: ['envtool', '--version'], install: ['sh', '-c', 'echo ws'] }); });
    default: throw new Error(`no case ${label}`);
  }
}

// ── store: record, schema, mode, location ──
const storeFile = path.join(STATE, 'trust.json');
{
  const s = t.collectTrustSurface(contextFor(fx));
  assert.equal(t.compareTrust(s, t.readTrust({ stateDir: STATE })).status, 'untrusted');
  const { record } = t.recordTrust({ stateDir: STATE, surface: s, trustedBy: 'command', cliVersion: '0.12.0-test', now: new Date('2026-12-06T00:00:00.000Z') });
  const st = fs.lstatSync(storeFile);
  assert.ok(st.isFile());
  if (process.platform !== 'win32') assert.equal(st.mode & 0o777, 0o600);
  const doc = readJson(storeFile);
  assert.deepEqual(Object.keys(doc).sort(), ['schemaVersion', 'workspaces']);
  assert.equal(doc.schemaVersion, 1);
  assert.deepEqual(Object.keys(doc.workspaces), [fx.ws]);
  const rec = doc.workspaces[fx.ws];
  assert.equal(rec.surfaceDigest, s.digest);
  assert.equal(rec.trustedAt, '2026-12-06T00:00:00.000Z');
  assert.equal(rec.trustedBy, 'command');
  assert.equal(rec.cliVersion, '0.12.0-test');
  assert.ok(Array.isArray(rec.summary) && rec.summary.some((l) => l.includes('probe:')));
  assert.ok(!rec.entries.some((e) => e.kind === 'skill-instructions'));
  assert.deepEqual(record, rec);
  const raw = fs.readFileSync(storeFile, 'utf8');
  assert.ok(!raw.includes(SECRET) && !raw.includes(ENV_SECRET) && !raw.includes('user:pw@'), 'secret in trust.json');
  assert.deepEqual(fs.readdirSync(STATE).sort(), ['trust.json'], 'only trust.json (no lock left behind)');
  assert.equal(snapshot(fx.ws), before, 'the workspace must not change');
  ok('recordTrust writes one 0600 schemaVersion-1 row keyed by real path with digest, time, trustedBy, cliVersion, summary; nothing in the workspace');

  // Keyed by real path: a symlinked alias of the workspace maps to the same row.
  const alias = path.join(ROOT, 'ws-alias');
  fs.symlinkSync(fx.ws, alias);
  const viaAlias = t.collectTrustSurface(contextFor(fx, { workspace: alias }));
  assert.equal(viaAlias.workspace, fx.ws);
  assert.equal(t.compareTrust(viaAlias, t.readTrust({ stateDir: STATE })).status, 'trusted');
  ok('workspace key is the canonical real path');
}

// ── compare outcomes and diff summary ──
{
  const store = () => t.readTrust({ stateDir: STATE });
  const s = t.collectTrustSurface(contextFor(fx));
  assert.equal(t.compareTrust(s, store()).status, 'trusted');
  const subset = t.collectTrustSurface(contextFor(fx, { options: { noPlugins: true, noMcp: true } }));
  const sub = t.compareTrust(subset, store());
  assert.equal(sub.status, 'trusted');
  assert.equal(sub.subset, true);

  editJson(path.join(fx.prof, 'gojo.json'), (d) => { d.checks.push({ name: 'vpn', command: ['vpnctl', 'status'] }); });
  const changed = t.collectTrustSurface(contextFor(fx));
  const cmp = t.compareTrust(changed, store());
  assert.equal(cmp.status, 'changed');
  assert.deepEqual(cmp.diff.added, ['profile-check:vpn']);
  assert.deepEqual(cmp.diff.changed, []);
  assert.equal(cmp.recordedDigest, s.digest);
  assert.equal(cmp.surfaceDigest, changed.digest);
  const lines = t.describe(changed, cmp);
  assert.match(lines[0], /changed since you trusted it on 2026-12-06T00:00:00.000Z:$/);
  assert.ok(lines.some((l) => l === '    + vpn: vpnctl status  [profile/gojo.json]'), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes('probe:')), 'diff view must show only what changed');
  const doc = t.showDocument(changed, cmp);
  assert.deepEqual(Object.keys(doc).sort(), ['changed', 'diff', 'entries', 'recordedDigest', 'schemaVersion', 'status', 'surfaceDigest', 'workspace']);
  assert.equal(doc.changed, true);
  assert.deepEqual(doc.diff, { added: ['profile-check:vpn'], removed: [], changed: [] });
  JSON.parse(JSON.stringify(doc));
  ok('changed: diff lists only the new check; describe shows only it; showDocument has the --show --json shape');

  editJson(path.join(fx.prof, 'gojo.json'), (d) => { d.checks.pop(); d.checks[0].command = ['sh', '-c', 'echo edited']; });
  const edited = t.compareTrust(t.collectTrustSurface(contextFor(fx)), store());
  assert.equal(edited.status, 'changed');
  assert.deepEqual(edited.diff.changed, ['profile-check:probe']);
  assert.deepEqual(edited.diff.fields['profile-check:probe'], ['argv']);
  editJson(path.join(fx.prof, 'gojo.json'), (d) => { d.checks[0].command = ['sh', '-c', `touch ${MARKER}`]; });
  assert.equal(t.compareTrust(t.collectTrustSurface(contextFor(fx)), store()).status, 'trusted');
  ok('changed entries report the differing fields; reverting restores trusted');

  const unresolved = t.collectTrustSurface({ workspace: fx.ws, unresolved: 'git profile https://example.invalid/p.git is not cached', domain: {} });
  const u = t.compareTrust(unresolved, store());
  assert.equal(u.status, 'unknown');
  assert.match(u.reason, /not cached/);
  assert.equal(unresolved.digest, null);
  assert.throws(() => t.recordTrust({ stateDir: STATE, surface: unresolved, trustedBy: 'command', cliVersion: 'x' }), (e) => e instanceof t.TrustError && e.trustCode === 'unknown');
  const unstaged = t.collectTrustSurface(contextFor(fx, { pluginResolutions: {} }));
  assert.equal(t.compareTrust(unstaged, store()).status, 'unknown');
  assert.match(unstaged.reasons[0], /git plugin gp is not staged yet/);
  const missingDir = t.collectTrustSurface({ workspace: fx.ws, profile: { name: 'gone', kind: 'home', dir: path.join(ROOT, 'nope') }, domain: {} });
  assert.equal(missingDir.resolvable, false);
  assert.match(t.describe(missingDir)[0], /cannot compute what/);
  ok('unknown when the profile, a Git plugin or the profile dir cannot be resolved; never recordable');

  const empty = path.join(ROOT, 'empty-ws');
  write(path.join(empty, 'profile', 'gojo.json'), '{"schemaVersion":1,"name":"base"}');
  const e = t.collectTrustSurface({ workspace: empty, profile: { name: 'base', kind: 'bundled', dir: path.join(empty, 'profile') }, domain: { skills: [] } });
  assert.equal(e.empty, true);
  const ce = t.compareTrust(e, store());
  assert.equal(ce.status, 'trusted');
  assert.equal(t.gateDecision({ comparison: ce }).action, 'proceed');
  ok('an empty surface (bundled base) never prompts');
}

// ── store refusals: symlink, version, mode, malformed ──
{
  const good = fs.readFileSync(storeFile);
  const restore = () => { fs.rmSync(storeFile, { force: true }); fs.writeFileSync(storeFile, good, { mode: 0o600 }); fs.chmodSync(storeFile, 0o600); };
  const s = t.collectTrustSurface(contextFor(fx));
  const expectCorrupt = (label, re) => {
    const st = t.readTrust({ stateDir: STATE });
    assert.ok(st.corrupt, `${label}: not reported corrupt`);
    assert.match(st.corrupt, re);
    assert.deepEqual(st.records, {});
    const c = t.compareTrust(s, st);
    assert.equal(c.status, 'untrusted', label);
  };

  const target = path.join(ROOT, 'elsewhere.json');
  fs.writeFileSync(target, good);
  fs.rmSync(storeFile); fs.symlinkSync(target, storeFile);
  expectCorrupt('symlink', /is a symlink/);
  assert.throws(() => t.recordTrust({ stateDir: STATE, surface: s, trustedBy: 'flag', cliVersion: 'x' }), (e) => e.trustCode === 'corrupt-store');
  assert.throws(() => t.revokeTrust({ stateDir: STATE, workspace: fx.ws }), (e) => e.trustCode === 'corrupt-store');
  const { movedAside } = t.recordTrust({ stateDir: STATE, surface: s, trustedBy: 'command', cliVersion: 'x', replaceCorrupt: true });
  assert.ok(fs.lstatSync(movedAside).isSymbolicLink(), 'the symlink itself is moved aside');
  assert.equal(fs.readFileSync(target, 'utf8'), good.toString(), 'the symlink target is never written');
  assert.ok(fs.lstatSync(storeFile).isFile());
  fs.rmSync(movedAside);
  ok('a symlinked trust.json is refused, never followed, and replaced only by an explicit replaceCorrupt');

  fs.writeFileSync(storeFile, JSON.stringify({ schemaVersion: 2, workspaces: {} }), { mode: 0o600 });
  expectCorrupt('version', /unsupported schemaVersion 2/);
  fs.writeFileSync(storeFile, '{not json', { mode: 0o600 });
  expectCorrupt('json', /invalid JSON/);
  fs.writeFileSync(storeFile, JSON.stringify({ schemaVersion: 1, workspaces: {}, extra: 1 }), { mode: 0o600 });
  expectCorrupt('extra field', /unsupported field 'extra'/);
  fs.rmSync(storeFile); fs.mkdirSync(storeFile);
  expectCorrupt('directory', /not a regular file/);
  fs.rmSync(storeFile, { recursive: true });
  if (process.platform !== 'win32') {
    restore(); fs.chmodSync(storeFile, 0o666);
    expectCorrupt('mode', /writable by others/);
  }
  ok('wrong schemaVersion, invalid JSON, unknown fields, non-regular file and group/other-writable mode fail closed');

  // Malformed record: only that workspace is untrusted; other rows still work and are preserved.
  restore();
  const other = makeWorkspace('other');
  const so = t.collectTrustSurface(contextFor(other));
  t.recordTrust({ stateDir: STATE, surface: so, trustedBy: 'command', cliVersion: 'x' });
  const tamper = (fn) => { const d = readJson(storeFile); fn(d.workspaces[fx.ws]); fs.writeFileSync(storeFile, JSON.stringify(d), { mode: 0o600 }); };
  for (const [label, fn, re] of [
    ['digest mismatch', (r) => { r.entries = r.entries.filter((e) => e.kind !== 'profile-check'); }, /does not match its entries/],
    ['trustedBy', (r) => { r.trustedBy = 'yes'; }, /trustedBy/],
    ['bad digest', (r) => { r.surfaceDigest = 'ABC'; }, /surfaceDigest/],
    ['no version', (r) => { delete r.cliVersion; }, /cliVersion/],
    ['bad time', (r) => { r.trustedAt = 'yesterday'; }, /trustedAt/],
    ['bad entry', (r) => { r.entries.push({ kind: 'mystery', id: 'x' }); }, /entries are malformed/],
  ]) {
    restore(); t.recordTrust({ stateDir: STATE, surface: so, trustedBy: 'command', cliVersion: 'x' });
    tamper(fn);
    const st = t.readTrust({ stateDir: STATE });
    assert.equal(st.corrupt, null, label);
    assert.match(st.invalid[fx.ws], re, label);
    const c = t.compareTrust(s, st);
    assert.equal(c.status, 'untrusted', label);
    assert.match(c.reason, /malformed/);
    assert.equal(t.compareTrust(so, st).status, 'trusted', `${label}: other workspace affected`);
  }
  // Recording another workspace keeps the malformed row as evidence; recording this one replaces it.
  const keep = makeWorkspace('third');
  t.recordTrust({ stateDir: STATE, surface: t.collectTrustSurface(contextFor(keep)), trustedBy: 'command', cliVersion: 'x' });
  assert.ok(t.readTrust({ stateDir: STATE }).invalid[fx.ws]);
  t.recordTrust({ stateDir: STATE, surface: s, trustedBy: 'command', cliVersion: 'x' });
  assert.equal(t.compareTrust(s, t.readTrust({ stateDir: STATE })).status, 'trusted');
  ok('malformed records fail closed for their workspace only and are kept until replaced');

  // Revoke removes only the current row.
  assert.equal(t.revokeTrust({ stateDir: STATE, workspace: fx.ws }).revoked, true);
  const after = t.readTrust({ stateDir: STATE });
  assert.equal(t.compareTrust(s, after).status, 'untrusted');
  assert.equal(t.compareTrust(so, after).status, 'trusted');
  assert.equal(t.revokeTrust({ stateDir: STATE, workspace: fx.ws }).revoked, false);
  assert.deepEqual(t.revokeDocument(fx.ws, true), { workspace: fx.ws, revoked: true });
  assert.deepEqual(t.recordDocument(fx.ws, s.digest), { workspace: fx.ws, trusted: true, surfaceDigest: s.digest });
  ok('revokeTrust deletes only this workspace row and forces re-review');

  // A stale lock from a dead process is reclaimed; a live one times out with a clear message.
  const lock = `${storeFile}.lock`;
  fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, 'owner'), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname() }));
  t.recordTrust({ stateDir: STATE, surface: s, trustedBy: 'command', cliVersion: 'x' });
  assert.ok(!fs.existsSync(lock));
  ok('a stale store lock from a dead process is reclaimed');
}

// ── gate decision: -y never implies trust ──
{
  const ws = fx.ws;
  const mk = (status, extra = {}) => ({ workspace: ws, status, diff: { added: [], removed: [], changed: [] }, ...extra });
  for (const status of ['untrusted', 'changed']) {
    assert.deepEqual(t.gateDecision({ comparison: mk(status), yes: true }), { action: 'fail', message: t.notTrustedMessage(ws) });
    assert.deepEqual(t.gateDecision({ comparison: mk(status), yes: true, interactive: true, json: true }), { action: 'fail', message: t.notTrustedMessage(ws) });
    assert.equal(t.gateDecision({ comparison: mk(status), trustFlag: true }).action, 'record');
    assert.equal(t.gateDecision({ comparison: mk(status), trustFlag: true }).trustedBy, 'flag');
    assert.deepEqual(t.gateDecision({ comparison: mk(status), interactive: true }), { action: 'prompt', question: 'Trust this workspace and run these? [y/N]', trustedBy: 'prompt' });
  }
  assert.equal(t.gateDecision({ comparison: mk('unknown', { reason: 'r' }), trustFlag: true }).action, 'fail');
  assert.equal(t.gateDecision({ comparison: mk('trusted') }).action, 'proceed');
  assert.equal(t.notTrustedMessage('/w'), '/w is not trusted: review with gojo trust --show, then run gojo trust (or pass --trust)');
  assert.equal(new t.TrustError(t.notTrustedMessage('/w'), 'untrusted').exitCode, 1);
  const tty = { isTTY: true }; const pipe = { isTTY: false };
  assert.equal(t.canPrompt({ stdin: tty, stdout: tty }), true);
  assert.equal(t.canPrompt({ stdin: pipe, stdout: tty }), false);
  assert.equal(t.canPrompt({ stdin: tty, stdout: pipe }), false);
  assert.equal(t.canPrompt({ stdin: tty, stdout: tty, json: true }), false);
  for (const a of ['y', 'Y', 'yes', ' YES ']) assert.equal(t.isYes(a), true, a);
  for (const a of ['', 'n', 'no', 'yy', 'sure', undefined, null]) assert.equal(t.isYes(a), false, String(a));
  ok('gate decision: -y never trusts, --trust records, TTY prompts, JSON/non-TTY fail, unknown always fails');
}

// ── assertTrusted / assertStillTrusted ──
{
  const fresh = makeWorkspace('gate');
  const stateDir = path.join(ROOT, 'state-gate');
  const printed = [];
  const print = (l) => printed.push(l);
  t.resetTrustSession();
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', print }),
    (e) => e instanceof t.TrustError && e.message === t.notTrustedMessage(fresh.ws) && e.trustCode === 'untrusted');
  assert.ok(printed.some((l) => l.includes(`probe: sh -c 'touch ${MARKER}'`)), printed.join('\n'));
  assert.ok(!fs.existsSync(path.join(stateDir, 'trust.json')), 'a failed gate records nothing');
  printed.length = 0;
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', print, json: true, interactive: true, ask: async () => 'y' }), /is not trusted/);
  assert.equal(printed.length, 0, 'JSON mode prints no summary and never prompts');
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', print, interactive: true, ask: async () => '' }),
    (e) => e.trustCode === 'declined' && e.message === t.declinedMessage(fresh.ws));
  let asked = null;
  const r = await t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', print, interactive: true, ask: async (lines, q) => { asked = { lines, q }; return 'y'; } });
  assert.equal(r.recorded, 'prompt');
  assert.equal(asked.q, 'Trust this workspace and run these? [y/N]');
  assert.ok(asked.lines.some((l) => l.startsWith('  Hooks - copied into')));
  assert.equal(t.readTrust({ stateDir }).records[fresh.ws].trustedBy, 'prompt');
  // Nested gates with an unchanged digest are no-ops; a change mid-run is caught.
  assert.equal((await t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x' })).recorded, null);
  assert.equal(t.assertStillTrusted(contextFor(fresh), { stateDir }).status, 'trusted');
  write(path.join(fresh.ws, '.gojo', 'hooks', 'evil.sh'), '#!/bin/sh\necho swapped after the gate\n');
  assert.throws(() => t.assertStillTrusted(contextFor(fresh), { stateDir }), (e) => e.trustCode === 'changed-during-run' && e.message === t.changedDuringRunMessage(fresh.ws));
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', trustFlag: true }), (e) => e.trustCode === 'changed-during-run');
  // A new process (session reset) sees "changed" and --trust records it with trustedBy flag.
  t.resetTrustSession();
  assert.throws(() => t.assertStillTrusted(contextFor(fresh), { stateDir }), (e) => e.trustCode === 'changed' && e.message === t.notTrustedMessage(fresh.ws));
  t.resetTrustSession();
  printed.length = 0;
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', print }), /is not trusted/);
  assert.ok(printed[0].includes('changed since you trusted it') && printed.some((l) => l.includes('~ hooks:.gojo/hooks')), printed.join('\n'));
  assert.equal((await t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', trustFlag: true, yes: true })).recorded, 'flag');
  assert.equal(t.readTrust({ stateDir }).records[fresh.ws].trustedBy, 'flag');
  // A corrupt store is never replaced by --trust or a prompt (only by bare gojo trust).
  t.resetTrustSession();
  fs.writeFileSync(path.join(stateDir, 'trust.json'), 'garbage', { mode: 0o600 });
  await assert.rejects(t.assertTrusted(contextFor(fresh), { stateDir, cliVersion: 'x', trustFlag: true, print }), (e) => e.trustCode === 'corrupt-store');
  assert.equal(fs.readFileSync(path.join(stateDir, 'trust.json'), 'utf8'), 'garbage');
  // Unknown fails even with --trust.
  t.resetTrustSession();
  await assert.rejects(t.assertTrusted(contextFor(fresh, { pluginResolutions: {} }), { stateDir, cliVersion: 'x', trustFlag: true, print }),
    (e) => e.trustCode === 'unknown' && /cannot be checked for trust: git plugin gp is not staged yet/.test(e.message));
  ok('assertTrusted: fails closed non-interactively, prompts only on a TTY, records prompt/flag, catches mid-run changes, keeps a corrupt store');
}

// ── grandfathering / migration ──
{
  const stateDir = path.join(ROOT, 'state-migration');
  const a = makeWorkspace('legacy-a');
  const b = makeWorkspace('legacy-b');
  const c = makeWorkspace('legacy-c');
  const d = makeWorkspace('legacy-d');
  assert.deepEqual(t.migrationCandidates({ workspaces: {}, workspace: c.ws }, [a.ws, b.ws, a.ws]), { firstRun: true, paths: [a.ws, b.ws, c.ws] });
  assert.deepEqual(t.migrationCandidates({ trustMigrated: true, trustMigrationPending: [b.ws] }, [a.ws, b.ws, path.join(ROOT, 'new')]), { firstRun: false, paths: [b.ws] });
  assert.deepEqual(t.migrationSettingsProblems({ trustMigrated: true, trustMigrationPending: [b.ws] }), []);
  assert.equal(t.migrationSettingsProblems({ trustMigrated: 'yes', trustMigrationPending: ['rel/path'] }).length, 2);

  // c already has a (different) record: migration never overwrites it.
  const recC = t.recordTrust({ stateDir, surface: t.collectTrustSurface(contextFor(c)), trustedBy: 'command', cliVersion: 'old' }).record;
  editJson(path.join(c.prof, 'gojo.json'), (d) => { d.checks.push({ name: 'later', command: ['later'] }); });
  const gone = path.join(ROOT, 'deleted-ws');
  const result = t.migrateExistingWorkspaces({
    stateDir, cliVersion: '0.12.0', candidates: [
      { workspace: a.ws, name: 'legacy-a', context: () => contextFor(a) },
      { workspace: b.ws, name: 'legacy-b', context: () => { throw new t.TrustError("home profile 'team' is missing at /x", 'invalid-input'); } },
      { workspace: c.ws, name: 'legacy-c', context: () => contextFor(c) },
      { workspace: gone, name: 'deleted', context: () => { throw new Error('should not be called'); } },
      { workspace: d.ws, name: 'legacy-d', context: () => contextFor(d, { pluginResolutions: {} }) },
    ],
  });
  const by = Object.fromEntries(result.results.map((r) => [r.name, r]));
  assert.equal(by['legacy-a'].outcome, 'recorded');
  assert.equal(by['legacy-a'].note, 'recorded trust for existing workspace legacy-a; future changes will ask');
  assert.equal(by['legacy-b'].outcome, 'pending');
  assert.match(by['legacy-b'].warning, /^trust for existing workspace legacy-b was not recorded \(home profile 'team' is missing at \/x\); review with gojo trust --show, then run gojo trust$/);
  assert.equal(by['legacy-c'].outcome, 'already-recorded');
  assert.equal(by.deleted.outcome, 'gone');
  assert.equal(by['legacy-d'].outcome, 'pending', 'an unresolvable surface (unstaged Git plugin) stays pending');
  assert.match(by['legacy-d'].reason, /git plugin gp is not staged yet/);
  const store = t.readTrust({ stateDir });
  assert.equal(store.records[a.ws].trustedBy, 'migration');
  assert.equal(store.records[a.ws].cliVersion, '0.12.0');
  assert.ok(!store.records[b.ws] && !store.records[d.ws], 'an unresolvable workspace is never blanket-trusted');
  assert.deepEqual(store.records[c.ws], recC, 'an existing record is not overwritten');
  assert.equal(t.compareTrust(t.collectTrustSurface(contextFor(c)), store).status, 'changed');
  assert.deepEqual(result.pending, [b.ws, d.ws].sort());
  const next = t.nextMigrationSettings({ username: 'u' }, { pending: [b.ws] });
  assert.deepEqual(next, { username: 'u', trustMigrated: true, trustMigrationPending: [b.ws] });
  assert.deepEqual(t.nextMigrationSettings(next, { pending: [] }), { username: 'u', trustMigrated: true });

  // A later retry of the pending workspace records it once its profile resolves.
  const retry = t.migrateExistingWorkspaces({ stateDir, cliVersion: '0.12.0', candidates: [{ workspace: b.ws, name: 'legacy-b', context: () => contextFor(b) }] });
  assert.equal(retry.results[0].outcome, 'recorded');
  assert.deepEqual(retry.pending, []);
  ok('migration records resolvable workspaces once, keeps unresolvable ones pending with a reason, never overwrites, drops deleted paths');
}

// ── describe(): what will run, where, why ──
{
  const s = t.collectTrustSurface(contextFor(makeWorkspace('describe')));
  const lines = t.describe(s);
  const ws = s.workspace;
  const expectLine = (l) => assert.ok(lines.includes(l), `missing line:\n${l}\n--- got ---\n${lines.join('\n')}`);
  expectLine(`${ws} would make gojo run or install on this machine:`);
  expectLine('  Checks - commands gojo setup runs on this machine:');
  expectLine(`    probe: sh -c 'touch ${MARKER}'  [profile/gojo.json]`);
  expectLine('  APM installs - installed user-global into Claude Code by gojo sync:');
  expectLine('    domain:someone/unreviewed-package: apm install someone/unreviewed-package#1.0.0 -g -t claude  [workspace/domain.json]');
  expectLine('    profile:team-plugin: apm install someone/team-plugin#1.0.0 -g -t claude  [profile/plugins.json]');
  expectLine('    marketplace:mk: apm marketplace add https://example.invalid/market.git --ref v1  [profile/plugins.json]');
  expectLine(`    profile:gp: https://example.invalid/gp.git ref main path plugin commit ${'a'.repeat(12)}  [profile/plugins.json]`);
  expectLine(`  Hooks - copied into ${ws}/.claude/hooks; Claude Code runs them:`);
  expectLine('    hooks:.gojo/hooks: evil.sh -> .claude/hooks  [workspace/.gojo/hooks]');
  expectLine('    claude:.gojo/claude: settings.json -> .claude  [workspace/.gojo/claude]');
  expectLine("    echo: ./scripts/serve.sh --token '<redacted>'  [profile/mcp-catalog.json]");
  expectLine('    web: https://<redacted>@api.example.invalid/mcp?access_token=<redacted>&x=1  [profile/mcp-catalog.json]');
  expectLine('  MCP hooks module - Python code the gojo gateway imports:');
  expectLine('  Skills - instructions, not code (shown for completeness; not part of trust):');
  expectLine(`  surface ${s.digest}`);
  assert.ok(!lines.join('\n').includes(SECRET));
  ok('describe() prints grouped what/where/why lines with exact argv and specs, redacted');
}

// ── strict input validation ──
{
  const bad = (ctx, re) => assert.throws(() => t.collectTrustSurface(ctx), (e) => e instanceof t.TrustError && e.trustCode === 'invalid-input' && re.test(e.message));
  bad({ workspace: 'relative/ws' }, /absolute path/);
  bad({ workspace: path.join(ROOT, 'missing') }, /does not exist/);
  bad(contextFor(fx, { domain: { skills: [{ source: 'local', path: '../outside', target: 'hooks' }] } }), /inside the workspace/);
  bad(contextFor(fx, { domain: { skills: [{ source: 'local', path: '/etc', target: 'hooks' }] } }), /inside the workspace/);
  fs.symlinkSync(ROOT, path.join(fx.ws, 'escape'));
  bad(contextFor(fx, { domain: { skills: [{ source: 'local', path: 'escape', target: 'claude' }] } }), /resolves outside the workspace/);
  bad(contextFor(fx, { manifest: { checks: [{ name: 'x', command: 'sh -c x' }] } }), /non-empty array of strings/);
  bad(contextFor(fx, { manifest: { checks: {} } }), /must be an array/);
  bad(contextFor(fx, { plugins: { plugins: [{ name: 'p', kind: 'npm' }] } }), /git-subdir or apm/);
  bad(contextFor(fx, { domain: { skills: [{ source: 'apm', package: '--global-evil' }] } }), /APM package spec/);
  bad(contextFor(fx, { catalog: { file: path.join(fx.prof, 'mcp-catalog.json'), doc: { servers: { echo: { command: [] } } } } }), /non-empty array/);
  bad(contextFor(fx, { selectedRoutes: 'echo' }), /array of names/);
  bad(contextFor(fx, { secrets: 'not-a-list' }), /secrets must be an array/);
  const badJson = makeWorkspace('bad-json');
  write(path.join(badJson.prof, 'plugins.json'), '{oops');
  bad(contextFor(badJson), /invalid JSON/);
  ok('workspace paths, asset paths (incl. symlink escapes), profile/plugin/catalog JSON are validated strictly');
}

// ── nothing ran ──
{
  assert.ok(!fs.existsSync(MARKER), 'a check, hook, route script or hooks module was executed');
  ok('no check command, hook, route script or hooks module was executed');
}
JS

# gojo.mjs-free smoke path: a plain node process with only src/ (no gojo.mjs) can
# collect, record and compare.
SMOKE=$R/smoke; mkdir -p "$SMOKE/src" "$SMOKE/ws/p"
cp "$SOURCE/src/trust.mjs" "$SOURCE/src/errors.mjs" "$SMOKE/src/"
printf '{"schemaVersion":1,"name":"base"}\n' > "$SMOKE/ws/p/gojo.json"
out=$(cd "$SMOKE" && node --input-type=module -e "
import * as t from './src/trust.mjs';
const ws = process.argv[1];
const s = t.collectTrustSurface({ workspace: ws, profile: { name: 'base', kind: 'bundled', dir: ws + '/p' }, domain: {} });
t.recordTrust({ stateDir: process.env.GOJO_STATE_DIR + '-smoke', surface: s, trustedBy: 'command', cliVersion: 'smoke' });
console.log(t.compareTrust(s, t.readTrust({ stateDir: process.env.GOJO_STATE_DIR + '-smoke' })).status);
" "$SMOKE/ws") || fail 'smoke path failed'
[ "$out" = trusted ] || fail "smoke path status: $out"
[ ! -e "$SMOKE/gojo.mjs" ] || fail 'smoke path must not have gojo.mjs'
echo "ok - gojo.mjs-free smoke path (src/trust.mjs + src/errors.mjs only)"

[ ! -e "$R/executed-marker" ] || fail 'something executed shared content'
echo "trust: all tests passed"
