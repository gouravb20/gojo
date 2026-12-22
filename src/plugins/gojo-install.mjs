/**
 * Install gojo's own Claude Code plugin through Claude's public CLI.
 *
 * This is deliberately separate from plugin detection: detection is read-only,
 * while this module is called only after the workspace trust gate and after
 * the user has consented (an interactive yes or --install-plugin). It never
 * passes --yes to Claude: a marketplace-declared install command must still be
 * shown to and accepted by the user. A non-interactive refusal leaves the
 * standalone skills/hooks path in place.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { askYes } from '../cli/prompt.mjs';
import { note, warn } from '../cli/output.mjs';
import { claudeDiagnostic, clearGojoPluginCache, detectGojoPlugin, GOJO_PLUGIN_ID } from './claude-code.mjs';

export const GOJO_MARKETPLACE = 'gouravb20/gojo';
export const GOJO_PLUGIN_INSTALL_COMMAND = `claude plugin install gojo --marketplace ${GOJO_MARKETPLACE} --scope user`;

const diagnostic = (result, fallback) => claudeDiagnostic(result?.stderr || result?.stdout || result?.error?.message || fallback, fallback);

const runClaude = (args, { cwd, spawn, interactive = false }) => spawn('claude', args, {
  cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
  stdio: interactive ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  windowsHide: true, shell: process.platform === 'win32',
});

/**
 * A previous local gojo marketplace can survive in Claude's settings after its
 * directory was deleted. Claude then refuses the GitHub source before install.
 * Remove only that demonstrably stale registration; never replace a live or
 * different marketplace merely because its source differs.
 */
function removeStaleMarketplace({ cwd, spawn, interactive, result }) {
  const text = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  if (!/source doesn'?t match its extraKnownMarketplaces entry/i.test(text)) return false;
  const listed = runClaude(['plugin', 'marketplace', 'list', '--json'], { cwd, spawn });
  if (listed?.error || listed?.status !== 0) return false;
  let rows;
  try { rows = JSON.parse(listed.stdout || ''); } catch { return false; }
  const gojo = Array.isArray(rows) && rows.find((row) => row?.name === 'gojo');
  if (!gojo || gojo.source !== 'directory' || typeof gojo.path !== 'string' || fs.existsSync(gojo.path)) return false;
  const removed = runClaude(['plugin', 'marketplace', 'remove', 'gojo'], { cwd, spawn, interactive });
  if (removed?.error || removed?.status !== 0) return false;
  note('removed the stale gojo marketplace registration whose local directory no longer exists');
  return true;
}

/** Run the official plugin install and verify that Claude enabled it here. */
export function installGojoPlugin({ cwd, spawn = spawnSync, interactive = false, scope = 'user' } = {}) {
  const args = ['plugin', 'install', 'gojo', '--marketplace', GOJO_MARKETPLACE, '--scope', scope];
  let result = runClaude(args, { cwd, spawn, interactive });
  if ((result?.error || result?.status !== 0) && removeStaleMarketplace({ cwd, spawn, interactive, result })) {
    result = runClaude(args, { cwd, spawn, interactive });
  }
  if (result?.error || result?.status !== 0) {
    return { ok: false, error: diagnostic(result, `claude plugin install exited ${result?.status ?? 'unknown'}`) };
  }
  clearGojoPluginCache();
  const detected = detectGojoPlugin({ cwd, spawn });
  if (!detected.enabled) {
    return { ok: false, error: detected.error || `${GOJO_PLUGIN_ID} is still not enabled for this workspace`, detected };
  }
  note(`installed ${GOJO_PLUGIN_ID} from ${GOJO_MARKETPLACE}; Claude Code will load it in new sessions`);
  return { ok: true, detected };
}

/**
 * Offer the official plugin during setup/sync. `--install-plugin` is the
 * explicit non-interactive consent. `-y` intentionally does not grant it,
 * matching setup's existing rule for machine-changing installs.
 */
export async function offerGojoPlugin(ws, opts = {}) {
  if (opts.noPlugins || opts.noAgents || opts.frozen) return null;
  const detect = opts.detectPlugin || detectGojoPlugin;
  const detected = detect({ cwd: ws });
  if (!detected.available || detected.enabled || detected.error) return detected;
  const hint = `${GOJO_PLUGIN_INSTALL_COMMAND} (or rerun gojo ${opts.command || 'sync'} --install-plugin)`;
  if (!opts.installPlugin) {
    if (opts.yes || opts.fromClone || !process.stdin.isTTY) {
      note(`gojo Claude Code plugin is not installed; install it with: ${hint}`);
      return detected;
    }
    if (!(await askYes('install the gojo Claude Code plugin (skills and guard hooks from gouravb20/gojo)?', true))) {
      note(`skipped gojo Claude Code plugin; install it later with: ${hint}`);
      return detected;
    }
  }
  const result = (opts.install || installGojoPlugin)({ cwd: ws, interactive: Boolean(process.stdin.isTTY) });
  if (!result.ok) {
    warn(`gojo Claude Code plugin was not installed: ${result.error}; standalone skills and hooks will be used. Install it with: ${hint}`);
    return result.detected || detected;
  }
  return result.detected;
}
