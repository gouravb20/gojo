import path from 'node:path';
import { readJson } from '../core/files.mjs';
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

/** Select (when asked) and verify the one profile this domain or machine uses. */
export async function configureProfile(ws, opts) {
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
 * Claude settings. Interactive configure offers user-scope hooks; -y and non-TTY
 * runs only print the command (user settings are never written silently).
 */
export async function offerUserScopeHooks(ws, opts) {
  let clones = 0;
  // An advisory hint must never abort configure: fail() exits unless run softly.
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
