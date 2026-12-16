import { fail, note, warn } from '../cli/output.mjs';
import { requireWorkspace } from '../services/status.mjs';
import { hooksFile, hooksHealth, manageHooks } from '../hooks/infra.mjs';
import { detectGojoPlugin, GOJO_PLUGIN_ID } from '../plugins/claude-code.mjs';
export function run(opts) {
  const sub = opts.positionals[0] || 'status';
  const scope = opts.scope || 'workspace';
  if (!['workspace', 'user'].includes(scope)) fail(`unknown hooks scope '${scope}' (workspace|user)`);
  const ws = scope === 'workspace' || sub === 'status' ? requireWorkspace(opts) : null;
  if (sub === 'status') {
    for (const s of ['workspace', 'user']) {
      const h = hooksHealth(s, ws);
      const state = h.error ? 'unreadable' : !h.present ? 'not installed' : h.broken.length ? 'installed, CANNOT RUN' : !h.complete ? 'incomplete' : h.stale.length ? 'installed (stale command)' : 'installed';
      note(`${s.padEnd(9)} ${state}  ${h.file}`);
      for (const b of h.broken) warn(`${s} hook \`${b.command}\` cannot run: ${b.reason}; main-clone and credential protections are OFF. Run gojo hooks install${s === 'user' ? ' --scope user' : ''}`);
      if (!h.broken.length && (h.stale.length || (h.present && !h.complete))) warn(`${s} hooks do not use this gojo's command; run gojo hooks install${s === 'user' ? ' --scope user' : ''} (gojo sync rewrites the workspace hooks)`);
    }
    return;
  }
  if (sub !== 'install' && sub !== 'uninstall') return fail('usage: gojo hooks [status]|install|uninstall [--scope workspace|user]');
  if (sub === 'install') {
    const plugin = (opts.detectPlugin || detectGojoPlugin)({ cwd: ws || process.cwd() });
    if (plugin.error) fail(`could not verify whether ${GOJO_PLUGIN_ID} is enabled: ${plugin.error}; no files were changed`);
    if (plugin.enabled) {
      warn(`${GOJO_PLUGIN_ID} is enabled and already supplies gojo hooks; skipping standalone installation to avoid duplicate handlers`);
      note(`skipped: ${hooksFile(scope, ws)}`);
      return;
    }
  }
  const changed = manageHooks(scope, ws, { remove: sub === 'uninstall' });
  note(`${changed ? (sub === 'install' ? 'installed' : 'removed') : 'already ' + (sub === 'install' ? 'installed' : 'absent')}: ${hooksFile(scope, ws)}`);
  if (sub === 'install' && scope === 'workspace') note('Claude sessions started inside a repository checkout (a main clone or task worktree) read that checkout\'s settings, not the workspace\'s; use --scope user for those (the hooks do nothing outside a gojo workspace)');
}
