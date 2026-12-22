import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from '../core/files.mjs';
import { stateDir } from '../core/env.mjs';
import {
  addUserToolDirsToPath, ensureShellPathBlock, findOnPath, inheritedPath, installForPlatform, installShimDirs,
  loginShellHasDir, mergeTools, pathWith, toolInstallProblem, toolsProblems, userToolDirs,
} from '../core/tools.mjs';
import { activeProfileDir, activeProfileName, namedProfile, resolveProfile } from '../domain/profiles.mjs';
import { assertWorkspaceStillTrusted } from './trust-gate.mjs';
import { spawnSync } from 'node:child_process';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { recordActionableNote } from '../diagnostics.mjs';
import { rawDomain } from '../domain/store.mjs';
import { profileRows, selectDomainProfile } from '../host/domain-config.mjs';
import { askChoice, askYes } from '../cli/prompt.mjs';
import { gojoSettingsFile, readGojoSettings } from '../core/settings.mjs';
import { setDefaultProfile } from '../domain/workspaces.mjs';
import { mainCloneDirs } from '../worktrees/paths.mjs';
import { loadDomain } from '../domain/load.mjs';
import { hooksFile, hooksState, manageHooks } from '../hooks/infra.mjs';
import { detectGojoPlugin, GOJO_PLUGIN_ID } from '../plugins/claude-code.mjs';
import { AZ_EXTENSION, AZ_EXTENSION_COMMAND, installAzExtension, needsAzExtension } from '../host/az-extension.mjs';
/**
 * Checks an environment declares in its gojo.json, e.g.
 *   "checks": [{"name": "vpn", "command": ["vpnctl", "status"],
 *               "missing": "install vpnctl", "failing": "run vpnctl up",
 *               "fix": ["vpnctl", "up"]}]
 * gojo runs the command and reports. A check that fails and declares `fix`
 * offers to run it, after the same consent as a tool install (a yes on a
 * terminal, or --install-tools): a fix changes the machine. Both commands are
 * part of the trust surface, so editing either asks for trust again.
 */
export async function runEnvironmentChecks(ws, opts = {}) {
  const checks = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).checks || [];
  if (!checks.length) return;
  assertWorkspaceStillTrusted(ws);
  const fixable = [];
  for (const c of checks) {
    const st = spawnSync(c.command[0], c.command.slice(1), { encoding: 'utf8', timeout: 20000 });
    const missing = st.error?.code === 'ENOENT';
    if (missing) warn(`${c.name}: ${c.command[0]} not found${c.missing ? ` - ${c.missing}` : ''}`);
    else if (st.status !== 0) {
      // A failing check keeps its note shape (it is guidance, not a gojo
      // problem) but still counts as an actionable warning under --strict.
      const text = `${c.name}: ${c.failing || `'${c.command.join(' ')}' failed`}`;
      note(text);
      recordActionableNote('environment-check', text);
    }
    else { note(`${c.name}: ${(st.stdout || '').trim().split('\n')[0] || 'ok'}`); continue; }
    if (Array.isArray(c.fix) && c.fix.length) fixable.push({ name: c.name, check: c.command, install: c.fix, hint: c.failing ? `\n  ${c.failing}` : '' });
  }
  if (!fixable.length) return;
  const consented = await installConsent(fixable, opts, { checks: true });
  if (!consented) return;
  const failed = [];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-check-fix-'));
  try {
    for (const f of fixable) {
      say(`fixing ${f.name}: ${f.install.join(' ')}`);
      const r = spawnSync(f.install[0], f.install.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], cwd: scratch });
      if (r.error || r.status !== 0) { warn(`${f.name}: fix failed`); failed.push(f.name); }
      else {
        const again = spawnSync(f.check[0], f.check.slice(1), { encoding: 'utf8', timeout: 20000 });
        if (again.status === 0) note(`${f.name}: fixed`);
        else { warn(`${f.name}: the check still fails after its fix`); failed.push(f.name); }
      }
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  if (failed.length) process.exitCode = 1;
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
  // gojo's PATH already includes ~/.local/bin (gojo.mjs);
  // the call keeps that true when this runs from elsewhere.
  addUserToolDirsToPath();
  const userPath = inheritedPath();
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
  // --install-tools is consent on its own (also for the PATH block when the
  // tools are already there); otherwise only a yes to the install question.
  const consented = missing.length ? await installConsent(missing, opts) : Boolean(opts.installTools);
  const failed = [];
  if (consented && missing.length) {
    // As root without sudo (a bare container) the sudo in vendor one-liners
    // would fail; as root it changes nothing, so a pass-through sudo stands in.
    const shims = installShimDirs({ dir: path.join(stateDir(), 'shims') });
    if (shims.length) note('running as root without sudo: the sudo in install commands is a no-op');
    const env = { ...process.env, PATH: [...shims, process.env.PATH].join(path.delimiter) };
    // Without a terminal nobody can answer an installer's question: apt gets
    // DEBIAN_FRONTEND (a real sudo may drop it) and every installer reads
    // /dev/null, so a prompt ends instead of waiting forever.
    const tty = process.stdin.isTTY;
    if (!tty && !env.DEBIAN_FRONTEND) env.DEBIAN_FRONTEND = 'noninteractive';
    // Vendor installers download into the current directory (the JFrog one
    // leaves ./jf there): run them in a scratch directory, not the workspace.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-install-'));
    try {
    for (const t of missing) {
      say(`installing ${t.name}: ${t.install.join(' ')}`);
      const r = spawnSync(t.install[0], t.install.slice(1), { stdio: [tty ? 'inherit' : 'ignore', 'inherit', 'inherit'], env, cwd: scratch });
      if (r.error || r.status !== 0) { warn(`${t.name}: install failed${t.hint}`); failed.push(t.name); continue; }
      const st = spawnSync(t.check[0], t.check.slice(1), { encoding: 'utf8', timeout: 20000 });
      if (st.error?.code === 'ENOENT') { warn(`${t.name}: still not on PATH after the install${t.hint}`); failed.push(t.name); }
      else note(`${t.name}: ${st.status === 0 ? ((st.stdout || '').trim().split('\n')[0] || 'installed') : 'installed, but its check command failed'}`);
    }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  }
  shellPathAdvice(declared, userPath, consented);
  if (failed.length) {
    warn(`not installed: ${failed.join(', ')}`);
    process.exitCode = 1;
  }
}

/**
 * Offer the azure-devops extension of az to a workspace with Azure DevOps
 * repositories (gojo finish and work item titles need it). The command is
 * fixed, not read from the workspace. --install-tools consents; otherwise a yes
 * on a terminal does (never -y, and not inside gojo clone, which asked once).
 */
export async function offerAzExtension(ws, opts = {}) {
  if (!needsAzExtension(rawDomain(ws) || {})) return;
  const hint = `az has no ${AZ_EXTENSION} extension (gojo finish and work item titles need it): ${AZ_EXTENSION_COMMAND}`;
  let yes = Boolean(opts.installTools);
  if (!yes) {
    if (opts.yes || opts.fromClone || !process.stdin.isTTY) { note(hint); return; }
    yes = await askYes(`install the ${AZ_EXTENSION} extension of az now?`, true);
  }
  if (!yes) { note(hint); return; }
  say(`installing the ${AZ_EXTENSION} extension: ${AZ_EXTENSION_COMMAND}`);
  if (installAzExtension()) note(`${AZ_EXTENSION} extension installed`);
  else { warn(`the ${AZ_EXTENSION} extension was not installed; run: ${AZ_EXTENSION_COMMAND}`); process.exitCode = 1; }
}

/**
 * Declared tools that are not on PATH and that gojo can install here (a lookup
 * only; nothing runs). gojo clone uses it to word its one install question.
 */
export function missingInstallableTools(ws) {
  try {
    const profileTools = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).tools;
    const declared = mergeTools(Array.isArray(profileTools) ? profileTools : [], rawDomain(ws)?.tools || []);
    const searchPath = pathWith(process.env.PATH || '', userToolDirs());
    return declared
      .filter((tool) => Array.isArray(tool?.check) && typeof tool.check[0] === 'string' && !findOnPath(tool.check[0], searchPath))
      .map((tool) => ({ name: String(tool.name || tool.check[0]), install: installForPlatform(tool.install) }))
      .filter((tool) => Array.isArray(tool.install) && tool.install.length);
  } catch { return []; }
}

/** Whether to install the missing tools: --install-tools, or a yes on a terminal (never -y). */
async function installConsent(missing, opts, { checks = false } = {}) {
  const names = missing.map((t) => t.name).join(', ');
  const commands = () => { for (const t of missing) note(`    ${t.name}: ${t.install.join(' ')}`); };
  if (opts.installTools) return true;
  // gojo clone already asked its one install question; a no there is final.
  if (!process.stdin.isTTY || opts.fromClone) {
    warn(checks ? `checks failed (${names}); run their fix with:` : `missing tools (${names}); install them with:`);
    commands();
    note('or re-run gojo setup --install-tools');
    return false;
  }
  say(checks ? `this environment declares checks that failed: ${names}` : `this environment declares tools that are not installed: ${names}`);
  commands();
  return askYes(checks ? 'run their fix now?' : 'install them now?', false);
}

/**
 * A declared tool found only in ~/.local/bin works for gojo but not in a new
 * terminal whose login shell lacks that directory (root's ~/.profile in a
 * container). On Linux, with install consent, gojo adds a marked block to
 * ~/.profile and ~/.bashrc; otherwise it prints the line to add.
 */
function shellPathAdvice(declared, inheritedPath, consented) {
  if (process.platform !== 'linux') return;
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const onlyThere = declared
    .map((t) => ({ name: t?.name, file: Array.isArray(t?.check) ? findOnPath(t.check[0]) : null }))
    .filter((t) => t.file && path.dirname(t.file) === localBin && !findOnPath(path.basename(t.file), inheritedPath));
  if (!onlyThere.length || loginShellHasDir(localBin, { envPath: inheritedPath })) return;
  const names = onlyThere.map((t) => t.name).join(', ');
  if (consented) {
    const changed = ensureShellPathBlock();
    if (changed.length) note(`${names} live in ${localBin}: added it to PATH in ${changed.join(', ')} (open a new shell)`);
    return;
  }
  warn(`${names} live in ${localBin}, which a new shell does not have on PATH; add it in ~/.profile: export PATH="$HOME/.local/bin:$PATH"`);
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
  const plugin = detectGojoPlugin({ cwd: ws });
  if (plugin.enabled) {
    note(`${GOJO_PLUGIN_ID} supplies gojo hooks; skipping the separate user-scope hook offer`);
    return;
  }
  let clones = 0;
  // An advisory hint must never abort setup: fail() exits unless run softly.
  try { if (rawDomain(ws)) clones = softly(() => mainCloneDirs(ws, loadDomain(ws)).length); } catch { return; }
  if (!clones || hooksState('user', ws)) return;
  const hint = 'user-scope gojo hooks guard Claude sessions started inside a main clone or task worktree: gojo hooks install --scope user';
  // gojo clone asks one question only; this offer stays a hint there.
  if (opts.yes || opts.fromClone || !process.stdin.isTTY) { note(hint); return; }
  if (!(await askYes('install user-scope gojo hooks (Claude settings in your home directory)?', true))) { note(hint); return; }
  try {
    manageHooks('user', ws);
    note(`installed gojo hooks in ${hooksFile('user', ws)}`);
  } catch (e) { warn(`user-scope gojo hooks were not installed: ${e.message}`); }
}
