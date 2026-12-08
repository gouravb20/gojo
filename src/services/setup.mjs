import path from 'node:path';
import { readJson } from '../core/files.mjs';
import { installForPlatform, mergeTools, toolInstallProblem, toolsProblems } from '../core/tools.mjs';
import { activeProfileDir, activeProfileName, namedProfile, resolveProfile } from '../domain/profiles.mjs';
import { assertWorkspaceStillTrusted } from './trust-gate.mjs';
import { spawnSync } from 'node:child_process';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { rawDomain } from '../domain/store.mjs';
import { profileRows, selectDomainProfile } from '../host/domain-config.mjs';
import { askChoice, askYes } from '../cli/prompt.mjs';
import { gojoSettingsFile, readGojoSettings } from '../core/settings.mjs';
import { setDefaultProfile } from '../domain/workspaces.mjs';
import { mainCloneDirs } from '../worktrees/paths.mjs';
import { loadDomain } from '../domain/load.mjs';
import { hooksFile, hooksState, manageHooks } from '../hooks/infra.mjs';
/**
 * Tool checks an environment declares in its gojo.json, e.g.
 *   "checks": [{"name": "vpn", "command": ["vpnctl", "status"],
 *               "missing": "install vpnctl", "failing": "run vpnctl up"}]
 * gojo only runs the command and reports; it never installs or logs in.
 */
export function runEnvironmentChecks(ws) {
  const checks = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).checks || [];
  if (!checks.length) return;
  assertWorkspaceStillTrusted(ws);
  for (const c of checks) {
    const st = spawnSync(c.command[0], c.command.slice(1), { encoding: 'utf8', timeout: 20000 });
    if (st.error?.code === 'ENOENT') {
      warn(`${c.name}: ${c.command[0]} not found${c.missing ? ` - ${c.missing}` : ''}`);
      continue;
    }
    note(`${c.name}: ${st.status === 0 ? ((st.stdout || '').trim().split('\n')[0] || 'ok') : (c.failing || `'${c.command.join(' ')}' failed`)}`);
  }
}

/**
 * Command-line tools an environment declares in its gojo.json, e.g.
 *   "tools": [{"name": "claude", "check": ["claude", "--version"],
 *              "install": ["bash", "-lc", "curl -fsSL https://claude.ai/install.sh | bash"],
 *              "hint": "https://claude.com/claude-code"}]
 * `gojo setup` installs the missing ones after a single confirmation that
 * defaults to no. -y never answers it: only an interactive yes or an explicit
 * --install-tools installs, so automation never changes the machine silently.
 * Tools are part of the trust surface, so an edited check or install command
 * asks for trust again before anything runs. `gojo sync` and `gojo init` never
 * install tools, and a tool without `install` stays an advisory warning.
 */
export async function setupDeclaredTools(ws, opts) {
  const profileTools = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).tools || [];
  if (!Array.isArray(profileTools)) fail('environment tools must be an array of {name, check, install?, hint?}');
  const workspaceTools = rawDomain(ws)?.tools || [];
  const workspaceProblems = toolsProblems(workspaceTools);
  if (workspaceProblems.length) fail(`domain.json: ${workspaceProblems.join('; ')}`);
  // The environment's shared tooling plus the workspace's own (its agent CLI);
  // a workspace entry replaces the environment's entry of the same name.
  const declared = mergeTools(profileTools, workspaceTools);
  if (!declared.length) return;
  const argv = (value, name, field) => {
    if (!Array.isArray(value) || !value.length || value.some((part) => typeof part !== 'string' || !part)) {
      fail(`environment tool ${name}: '${field}' must be a non-empty array of arguments, not a shell string`);
    }
    return value;
  };
  assertWorkspaceStillTrusted(ws);
  const missing = [];
  for (const [index, tool] of declared.entries()) {
    const name = typeof tool?.name === 'string' && tool.name ? tool.name : fail(`environment tool #${index + 1}: 'name' is required`);
    const check = argv(tool.check, name, 'check');
    const installProblem = toolInstallProblem(tool.install);
    if (installProblem) fail(`environment tool ${name}: ${installProblem}`);
    // A per-platform install has no command on the platforms it does not name;
    // those get the hint, never another platform's installer.
    const install = installForPlatform(tool.install);
    const hint = tool.hint ? ` - ${tool.hint}` : '';
    const st = spawnSync(check[0], check.slice(1), { encoding: 'utf8', timeout: 20000 });
    if (st.error?.code !== 'ENOENT') { note(`${name}: already installed`); continue; }
    if (!install) { warn(`${name}: ${check[0]} not found${hint}`); continue; }
    missing.push({ name, check, install, hint });
  }
  if (!missing.length) return;
  const commands = () => { for (const t of missing) note(`    ${t.name}: ${t.install.join(' ')}`); };
  if (!opts.installTools) {
    if (!process.stdin.isTTY) {
      warn(`missing tools (${missing.map((t) => t.name).join(', ')}); install them with:`);
      commands();
      note('or re-run gojo setup --install-tools');
      return;
    }
    say(`this environment declares tools that are not installed: ${missing.map((t) => t.name).join(', ')}`);
    commands();
    if (!(await askYes('install them now?', false))) return;
  }
  for (const t of missing) {
    say(`installing ${t.name}: ${t.install.join(' ')}`);
    const r = spawnSync(t.install[0], t.install.slice(1), { stdio: 'inherit' });
    if (r.error || r.status !== 0) { warn(`${t.name}: install failed${t.hint}`); continue; }
    const st = spawnSync(t.check[0], t.check.slice(1), { encoding: 'utf8', timeout: 20000 });
    if (st.error?.code === 'ENOENT') warn(`${t.name}: still not on PATH after the install${t.hint}`);
    else note(`${t.name}: ${st.status === 0 ? ((st.stdout || '').trim().split('\n')[0] || 'installed') : 'installed, but its check command failed'}`);
  }
}

/** Select (when asked) and verify the one profile this domain or machine uses. */
export async function setupProfile(ws, opts) {
  say('profile');
  const hasDomain = Boolean(rawDomain(ws));
  let requested = opts.profile || '';
  if (requested && !namedProfile(ws, requested)) {
    fail(`unknown bundled/home profile '${requested}'; see gojo profile list`);
  }
  if (hasDomain) {
    if (requested && selectDomainProfile(ws, requested)) {
      note(`domain profile set to ${requested}; run gojo sync --update-lock to refresh domain.lock.json`);
    }
  } else {
    const names = profileRows().map((row) => row.name).filter((name, i, all) => all.indexOf(name) === i);
    if (!requested && !opts.yes) requested = await askChoice('Default profile for new domains', names, activeProfileName(ws));
    if (requested && requested !== readGojoSettings().defaultProfile) {
      setDefaultProfile(requested);
      note(`defaultProfile=${requested} (${gojoSettingsFile()}); used when scaffolding new domains`);
    }
  }
  const resolved = resolveProfile(ws);
  const manifest = readJson(path.join(resolved.dir, 'gojo.json'), {});
  const at = resolved.info.commit ? ` @ ${resolved.info.commit.slice(0, 12)}` : '';
  note(`${hasDomain ? 'domain profile' : 'default profile'}: ${manifest.name}${manifest.version ? ` ${manifest.version}` : ''} (${resolved.info.kind}${at})`);
  note(`location: ${resolved.dir}`);
  const features = Object.entries(manifest.features || {}).filter(([, v]) => v).map(([k]) => k);
  note(`features: ${features.length ? features.join(', ') : '(none)'}`);
  return resolved;
}

/**
 * Sessions started inside a main clone or task worktree read only the user
 * Claude settings. Interactive setup offers user-scope hooks; -y and non-TTY
 * runs only print the command (user settings are never written silently).
 */
export async function offerUserScopeHooks(ws, opts) {
  let clones = 0;
  // An advisory hint must never abort setup: fail() exits unless run softly.
  try { if (rawDomain(ws)) clones = softly(() => mainCloneDirs(ws, loadDomain(ws)).length); } catch { return; }
  if (!clones || hooksState('user', ws)) return;
  const hint = 'user-scope gojo hooks guard Claude sessions started inside a main clone or task worktree: gojo hooks install --scope user';
  if (opts.yes || !process.stdin.isTTY) { note(hint); return; }
  if (!(await askYes('install user-scope gojo hooks (Claude settings in your home directory)?', true))) { note(hint); return; }
  try {
    manageHooks('user', ws);
    note(`installed gojo hooks in ${hooksFile('user', ws)}`);
  } catch (e) { warn(`user-scope gojo hooks were not installed: ${e.message}`); }
}
