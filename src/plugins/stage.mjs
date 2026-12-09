import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { assertNoSymlinkBelow, containedRelative, isWithin, simpleName } from '../core/paths.mjs';
import { fail, invocation, note, say, softly, warn } from '../cli/output.mjs';
import { cfg, stateDir } from '../core/env.mjs';
import { spawnSync } from 'node:child_process';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { assertCommit, assertGitSource, repositoryHead } from '../core/git.mjs';
import { backupDestination, writeFileAtomic } from '../core/files.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { packageVersion } from '../domain/lock.mjs';
import { assertWorkspaceStillTrusted } from '../services/trust-gate.mjs';
export const preparedPluginSurfaces = new Map();

/** A skill directory gojo may replace: a simple name directly inside the Claude skills dir. */
export function skillDir(name) {
  if (!simpleName(name)) fail(`skill name ${JSON.stringify(name)} must be a simple name`);
  return assertNoSymlinkBelow(claudeSkillsDir(), path.join(claudeSkillsDir(), name), `skill ${name}`);
}

export const claudeConfigDir = () => cfg('CLAUDE_CONFIG_DIR', path.join(os.homedir(), '.claude'));

export const claudeSkillsDir = () => path.join(claudeConfigDir(), 'skills');

export const pluginStateRoot = () => path.join(stateDir(), 'plugins');

export const pluginStageRoot = () => path.join(pluginStateRoot(), 'staged');

export function haveCmd(cmd) { return !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error; }

export function runApm(args, opts = {}) {
  const r = spawnSync('apm', args, { encoding: 'utf8', ...opts });
  if (r.error) fail('apm CLI not found; install APM first (see README)');
  return r;
}

export function ensureMarketplace(config = pluginConfig()) {
  const mp = config.marketplace;
  if (!mp) return;
  const listed = runApm(['marketplace', 'list']);
  if ((listed.stdout || '').includes(mp.name)) { note(`apm marketplace: ${mp.name} (registered)`); return; }
  // `apm marketplace add` refuses a repo#ref value combined with --ref, so the
  // ref is split out of the repo spec and passed only through --ref.
  const hash = mp.repo.lastIndexOf('#');
  const base = hash > 0 ? mp.repo.slice(0, hash) : mp.repo;
  const embedded = hash > 0 ? mp.repo.slice(hash + 1) : '';
  const ref = mp.ref || embedded;
  say(`registering APM marketplace ${mp.name} at ${base}${ref ? ` (${ref})` : ''}`);
  const r = runApm(['marketplace', 'add', base, '--name', mp.name, ...(ref ? ['--ref', ref] : [])]);
  if (r.status !== 0) fail(`could not register APM marketplace ${mp.name}: ${(r.stderr || r.stdout || '').trim().slice(-400)}`);
  note(`apm marketplace: ${mp.name} (registered)`);
}

export function pluginSourceDir(plugin) {
  const slug = path.basename(plugin.repo || 'plugin').replace(/\.git$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '') || 'plugin';
  const key = crypto.createHash('sha256').update(`${plugin.repo}#${plugin.ref}`).digest('hex').slice(0, 8);
  return path.join(pluginStateRoot(), 'sources', `${slug}-${plugin.ref.replace(/[^A-Za-z0-9._-]+/g, '-')}-${key}`);
}

export function stageGitPlugin(plugin, lockedCommit = null) {
  const src = pluginSourceDir(plugin);
  assertGitSource(plugin.repo, `plugin ${plugin.name}`);
  if (lockedCommit) {
    assertCommit(lockedCommit, `domain.lock.json profile:${plugin.name}`);
    if (!fs.existsSync(path.join(src, '.git'))) {
      fs.mkdirSync(path.dirname(src), { recursive: true });
      say(`fetching ${plugin.name} from ${plugin.repo} for locked commit`);
      const clone = spawnSync('git', ['clone', '--no-checkout', '--', plugin.repo, src], { encoding: 'utf8' });
      if (clone.status !== 0) fail(`could not fetch ${plugin.name}: ${(clone.stderr || '').trim().slice(-400)}`);
    }
    const present = spawnSync('git', ['-C', src, 'cat-file', '-e', `${lockedCommit}^{commit}`], { encoding: 'utf8' });
    if (present.status !== 0) {
      const fetch = spawnSync('git', ['-C', src, 'fetch', '--depth', '1', '--', 'origin', lockedCommit], { encoding: 'utf8' });
      if (fetch.status !== 0) fail(`locked commit ${lockedCommit} is unavailable for ${plugin.name}: ${(fetch.stderr || '').trim().slice(-400)}`);
    }
    const checkout = spawnSync('git', ['-C', src, 'checkout', '--detach', lockedCommit], { encoding: 'utf8' });
    if (checkout.status !== 0) fail(`could not check out locked ${plugin.name}: ${(checkout.stderr || '').trim().slice(-400)}`);
  } else if (fs.existsSync(path.join(src, '.git'))) {
    say(`refreshing ${plugin.name} source (${plugin.ref})`);
    const f = spawnSync('git', ['-C', src, 'fetch', '--depth', '1', '--', 'origin', plugin.ref], { encoding: 'utf8' });
    if (f.status !== 0) fail(`could not fetch ${plugin.name}: ${(f.stderr || '').trim().slice(-400)}`);
    const reset = spawnSync('git', ['-C', src, 'reset', '--hard', 'FETCH_HEAD'], { encoding: 'utf8' });
    if (reset.status !== 0) fail(`could not update ${plugin.name}: ${(reset.stderr || '').trim().slice(-400)}`);
  } else {
    fs.mkdirSync(path.dirname(src), { recursive: true });
    say(`fetching ${plugin.name} from ${plugin.repo} (${plugin.ref})`);
    const clone = spawnSync('git', ['clone', '--depth', '1', '--branch', plugin.ref, '--', plugin.repo, src],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (clone.status !== 0) fail(`could not fetch ${plugin.name}: ${(clone.stderr || '').trim().slice(-400)}`);
  }

  const from = path.join(src, plugin.path || '');
  if (!fs.existsSync(from)) fail(`plugin path missing in ${plugin.name}: ${plugin.path || '.'}`);
  // A symlink inside the cloned repository must not make the plugin path (and
  // with it the copy and the sanitize removals below) point outside the clone.
  if (!isWithin(fs.realpathSync(src), fs.realpathSync(from)) || !fs.statSync(from).isDirectory()) {
    fail(`plugin ${plugin.name}: path ${plugin.path || '.'} resolves outside its repository or is not a directory`);
  }
  if (!simpleName(plugin.name)) fail(`plugin name ${JSON.stringify(plugin.name)} must be a simple name`);
  const stage = assertNoSymlinkBelow(pluginStageRoot(), path.join(pluginStageRoot(), plugin.name), `plugin ${plugin.name} stage`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(stage), { recursive: true });
  fs.cpSync(fs.realpathSync(from), stage, { recursive: true, verbatimSymlinks: true });
  // APM treats a root hooks.json as a hook primitive and rejects plugin-native
  // event names. The package's mod assets stay under .apm/skills/.../assets.
  for (const rel of plugin.sanitize || []) {
    if (!containedRelative(rel)) fail(`plugin ${plugin.name}: sanitize entry ${JSON.stringify(rel)} must be a relative path`);
    fs.rmSync(assertNoSymlinkBelow(stage, path.join(stage, rel), `plugin ${plugin.name} sanitize`), { recursive: true, force: true });
  }
  return stage;
}

export function backupSkill(name, nextSkillFile, expectedText = null) {
  const dir = skillDir(name);
  if (!fs.existsSync(dir)) return;
  let differs = true;
  const expected = expectedText ?? (nextSkillFile && fs.existsSync(nextSkillFile) ? fs.readFileSync(nextSkillFile, 'utf8') : null);
  if (expected !== null) {
    const a = path.join(dir, 'SKILL.md');
    differs = !fs.existsSync(a) || fs.readFileSync(a, 'utf8') !== expected;
  }
  if (!differs) return;
  const dest = backupDestination(`${name}-before-apm`);
  fs.cpSync(dir, dest, { recursive: true, verbatimSymlinks: true });
  note(`backup: ${dest}`);
}

/**
 * Uninstall local APM entries left by earlier stages (a renamed or removed
 * plugin, a temporary directory). `keep` lists the stages the current
 * plugins.json installs: those are never removed, or each git-subdir plugin
 * would uninstall the one installed just before it.
 */
export function removeStaleStagedDeps(stage, keep = []) {
  const file = path.join(os.homedir(), '.apm', 'apm.yml');
  if (!fs.existsSync(file)) return;
  const current = new Set([stage, ...keep].filter(Boolean).map((p) => path.resolve(p)));
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = /^    - (.+)$/.exec(line);
    if (!m || !path.isAbsolute(m[1]) || current.has(path.resolve(m[1]))) continue;
    if (!m[1].startsWith(pluginStageRoot()) && !m[1].startsWith(os.tmpdir()) &&
        !m[1].startsWith('/private/tmp/') && !m[1].startsWith('/tmp/')) continue;
    note(`removing stale local APM entry: ${path.basename(m[1])}`);
    runApm(['uninstall', m[1], '-g', '--trust-lockfile']);
  }
}

/** Deploy an APM-installed skill under another name (a profile plugin entry with `aliasOf`). */
export function syncSkillAlias(plugin) {
  const from = skillDir(plugin.aliasOf);
  if (!fs.existsSync(path.join(from, 'SKILL.md'))) {
    fail(`APM installed no '${plugin.aliasOf}' skill; cannot create ${plugin.name}`);
  }
  const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let text = fs.readFileSync(path.join(from, 'SKILL.md'), 'utf8')
    .replace(new RegExp(`^name:[ \\t]*${escapeRe(plugin.aliasOf)}[ \\t]*$`, 'm'), `name: ${plugin.name}`)
    .replace(new RegExp(`^# ${escapeRe(plugin.aliasOf)}[ \\t]*$`, 'm'), `# ${plugin.name}`);
  const dest = skillDir(plugin.name);
  backupSkill(plugin.name, null, text);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(fs.realpathSync(from), dest, { recursive: true, verbatimSymlinks: true });
  writeFileAtomic(path.join(dest, 'SKILL.md'), text);
  note(`${plugin.name}: deployed as an APM-backed alias of ${plugin.aliasOf}`);
}

/** Resolutions already staged by an earlier invocation; never fetches or writes. */
export function stagedPluginResolutions(ws) {
  const out = {};
  let config;
  try { config = pluginConfig(ws); } catch { return out; }
  for (const plugin of config.plugins || []) {
    if (plugin.kind !== 'git-subdir') continue;
    const source = pluginSourceDir(plugin);
    const stage = path.join(pluginStageRoot(), plugin.name);
    if (!fs.existsSync(path.join(source, '.git')) || !fs.existsSync(stage)) continue;
    try { out[plugin.name] = { commit: repositoryHead(source), dir: stage }; } catch { /* collection reports it unstaged */ }
  }
  return out;
}

/** Fetch/stage executable plugin content, without APM or Claude writes. */
/** The git-subdir plugins whose locked repository, ref or path differs from plugins.json. */
export function lockedPluginMismatches(config, lock) {
  return (config.plugins || []).filter((plugin) => {
    if (plugin.kind !== 'git-subdir') return false;
    const locked = lock?.packages?.find((item) => item.name === `profile:${plugin.name}` && item.source === 'git');
    return Boolean(locked) && (locked.repository !== plugin.repo || locked.ref !== plugin.ref || locked.path !== (plugin.path || ''));
  }).map((plugin) => plugin.name);
}

export function preparePlugins(opts = {}) {
  const ws = opts.ws || opts.workspacePath || workspaceDir();
  const config = pluginConfig(ws);
  const prepared = { ws, config, resolutions: {}, trustResolutions: {}, stages: {} };
  const mismatched = new Set(lockedPluginMismatches(config, opts.lock));
  for (const plugin of config.plugins || []) {
    if (plugin.kind === 'git-subdir') {
      const locked = opts.lock?.packages?.find((item) => item.name === `profile:${plugin.name}` && item.source === 'git');
      if (mismatched.has(plugin.name)) fail(`locked source for ${plugin.name} does not match the profile declaration`);
      const stage = stageGitPlugin(plugin, locked?.commit || null);
      const commit = repositoryHead(pluginSourceDir(plugin));
      prepared.stages[plugin.name] = stage;
      prepared.resolutions[`profile:${plugin.name}`] = { commit };
      prepared.trustResolutions[plugin.name] = { commit, dir: stage };
    } else if (plugin.kind === 'apm') {
      prepared.resolutions[`profile:${plugin.name}`] = { version: packageVersion(plugin.package) };
    }
  }
  preparedPluginSurfaces.set(path.resolve(ws), prepared.trustResolutions);
  return prepared;
}

/** Install an already prepared surface; the trust re-check precedes all APM/Claude writes. */
export function executePreparedPlugins(prepared, opts = {}) {
  const { ws, config, resolutions, stages } = prepared;
  const cfgPlugins = config.plugins || [];
  if (!cfgPlugins.length) { note('no mandatory plugins configured'); return resolutions; }
  // The re-check must see the same surface the gate saw (--no-mcp and the
  // like), so the invocation's options come first.
  assertWorkspaceStillTrusted(ws, { ...invocation.options, ...opts });
  if (!haveCmd('apm')) fail('apm CLI not found; install APM before syncing mandatory plugins');
  fs.mkdirSync(claudeSkillsDir(), { recursive: true });
  // One plugin failing (a registry login missing, a repository unreachable)
  // must not hide the others: each is tried, then every failure is reported.
  const failures = [];
  const attempt = (label, fn) => {
    try { softly(fn); } catch (e) { warn(`${label}: ${e.message}`); failures.push(label); }
  };
  attempt(`marketplace ${config.marketplace?.name || ''}`.trim(), () => ensureMarketplace(config));
  for (const plugin of cfgPlugins) {
    say(`plugin ${plugin.name} (mandatory)`);
    attempt(plugin.name, () => installPlugin(plugin, stages));
  }
  if (failures.length) fail(`mandatory plugins not installed: ${failures.join(', ')} (the messages above say why; re-run once fixed)`);
  return resolutions;
}

function installPlugin(plugin, stages) {
  const hint = plugin.hint ? ` - ${plugin.hint}` : '';
  if (plugin.kind === 'git-subdir') {
    const stage = stages[plugin.name];
    backupSkill(plugin.name, path.join(stage, '.apm', 'skills', plugin.name, 'SKILL.md'));
    removeStaleStagedDeps(stage, Object.values(stages));
    const r = runApm(['install', stage, '-g', '-t', 'claude', '--force'], { stdio: 'inherit' });
    if (r.status !== 0) fail(`APM install failed for ${plugin.name}${hint}`);
    const deployed = path.join(claudeSkillsDir(), plugin.name, 'SKILL.md');
    if (!fs.existsSync(deployed)) fail(`APM reported success but ${plugin.name} is not deployed`);
    note(`${plugin.name}: installed at ${path.dirname(deployed)}`);
  } else if (plugin.kind === 'apm') {
    const r = runApm(['install', plugin.package, '-g', '-t', 'claude'], { stdio: 'inherit' });
    if (r.status !== 0) fail(`APM install failed for ${plugin.package}${hint || ' - a registry package needs its registry configured for APM (see the profile docs)'}`);
    if (plugin.aliasOf) syncSkillAlias(plugin);
  }
}
