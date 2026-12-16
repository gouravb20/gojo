import fs from 'node:fs';
import path from 'node:path';
import { replaceTree } from '../domain/repositories.mjs';
import { assertNoSymlinkBelow, safeDomainPath } from '../core/paths.mjs';
import { assertWorkspaceStillTrusted } from './trust-gate.mjs';
import { bundledSkillNames } from '../host/skills.mjs';
import { detectGojoPlugin, GOJO_PLUGIN_ID } from '../plugins/claude-code.mjs';
import { fail, note, warn } from '../cli/output.mjs';
export function materializeOne(ws, source, dest, label) {
  if (replaceTree(ws, source, dest, label)) note(`materialized ${label}`);
}

/** Read-only path/symlink validation kept ahead of the trust gate. */
export function preflightDomainAssetTargets(ws, domain) {
  for (const item of domain.skills || []) {
    if (item.source !== 'local') continue;
    const targetKind = item.target || 'skills';
    if (!['skills', 'hooks', 'claude'].includes(targetKind)) fail(`unsupported local asset target '${targetKind}'`);
    const source = safeDomainPath(ws, item.path, `skills path ${item.path}`);
    if (!fs.existsSync(source)) continue;
    const destRoot = targetKind === 'claude' ? path.join(ws, '.claude') : path.join(ws, '.claude', targetKind);
    assertNoSymlinkBelow(ws, destRoot, `${targetKind} target`);
    for (const name of fs.readdirSync(source)) {
      if (name !== '.DS_Store') assertNoSymlinkBelow(ws, path.join(destRoot, name), `${targetKind}-${name}`);
    }
  }
}

export function materializeDomainAssets(ws, domain, { detectPlugin = detectGojoPlugin } = {}) {
  const bundled = new Set(bundledSkillNames());
  let plugin;
  const suppliedByPlugin = (name) => {
    if (!bundled.has(name)) return false;
    if (!plugin) plugin = detectPlugin({ cwd: ws });
    if (plugin.error) {
      warn(`could not verify whether ${GOJO_PLUGIN_ID} is enabled (${plugin.error}); standalone skills will be synced and may duplicate plugin skills`);
      plugin = { ...plugin, error: null };
    }
    return plugin.enabled;
  };
  if ((domain.skills || []).some((item) => item.source === 'local' && ['hooks', 'claude'].includes(item.target))) {
    assertWorkspaceStillTrusted(ws);
  }
  for (const item of domain.skills || []) {
    if (item.source !== 'local') continue;
    const targetKind = item.target || 'skills';
    if (!['skills', 'hooks', 'claude'].includes(targetKind)) fail(`unsupported local asset target '${targetKind}'`);
    const source = safeDomainPath(ws, item.path, `skills path ${item.path}`);
    if (!fs.existsSync(source)) continue;
    const destRoot = targetKind === 'claude' ? path.join(ws, '.claude') : path.join(ws, '.claude', targetKind);
    // `.claude` (and `.claude/<kind>`) must be real directories of this workspace.
    assertNoSymlinkBelow(ws, destRoot, `${targetKind} target`);
    fs.mkdirSync(destRoot, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      if (name === '.DS_Store') continue;
      if (targetKind === 'skills' && suppliedByPlugin(name)) {
        note(`skipped bundled skill ${name}: ${GOJO_PLUGIN_ID} supplies it`);
        continue;
      }
      // Non-gojo/local custom skills continue to materialize normally.
      materializeOne(ws, path.join(source, name), path.join(destRoot, name), `${targetKind}-${name}`);
    }
  }
}
