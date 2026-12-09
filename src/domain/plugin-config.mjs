// APM deploys to the active Claude config home (CLAUDE_CONFIG_DIR, default
// ~/.claude). gojo never uses a per-workspace .claude-home.
import fs from 'node:fs';
import path from 'node:path';
import { workspaceDir } from '../core/workspace.mjs';
import { profileAsset } from './profiles.mjs';
import { HERE } from '../core/env.mjs';
import { readJsonStrict } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';
import { containedRelative, simpleName } from '../core/paths.mjs';
import { gitRefProblem, gitSourceProblem } from '../core/git.mjs';
export const pluginConfig = (ws = workspaceDir()) => {
  const file = profileAsset('plugins.json', ws);
  const source = fs.existsSync(file) ? file : path.join(HERE, 'plugins.json');
  const doc = readJsonStrict(source, { plugins: [] });
  const problems = pluginConfigProblems(doc);
  if (problems.length) fail(`${source} is invalid:\n  - ${problems.join('\n  - ')}`);
  return doc;
};

/**
 * plugins.json comes from a shared profile. Every name becomes a directory
 * under the Claude skills dir or gojo's state, and every path is joined onto a
 * cloned repository, so they are validated before anything is removed or copied.
 */
export function pluginConfigProblems(doc) {
  const problems = [];
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.plugins ?? [])) return ['plugins must be an array'];
  const names = new Set();
  (doc.plugins || []).forEach((p, i) => {
    const at = `plugins[${i}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) { problems.push(`${at} must be an object`); return; }
    if (!simpleName(p.name)) problems.push(`${at}.name must be a simple name (letters, digits, . _ -)`);
    else if (names.has(p.name)) problems.push(`${at}.name '${p.name}' is declared twice`);
    else names.add(p.name);
    if (!['git-subdir', 'apm'].includes(p.kind)) problems.push(`${at}.kind must be git-subdir or apm`);
    if (p.aliasOf !== undefined && (!simpleName(p.aliasOf) || p.aliasOf === p.name)) problems.push(`${at}.aliasOf must be another simple skill name`);
    if (p.hint !== undefined && (typeof p.hint !== 'string' || !p.hint.trim() || p.hint.length > 300)) problems.push(`${at}.hint must be a short text (what to do when the install fails)`);
    if (p.kind === 'git-subdir') {
      const source = gitSourceProblem(p.repo);
      if (source && source !== 'file') problems.push(`${at}.repo ${source}`);
      const ref = gitRefProblem(p.ref);
      if (ref) problems.push(`${at}.ref ${ref}`);
      if (p.path !== undefined && p.path !== '' && !containedRelative(p.path)) problems.push(`${at}.path must be a relative path inside the repository`);
      if (p.sanitize !== undefined && (!Array.isArray(p.sanitize) || !p.sanitize.every((s) => containedRelative(s) && s !== '.'))) {
        problems.push(`${at}.sanitize must list relative paths inside the plugin`);
      }
    }
    if (p.kind === 'apm' && (typeof p.package !== 'string' || !p.package.trim() || p.package.startsWith('-'))) {
      problems.push(`${at}.package must be a non-empty APM package spec`);
    }
  });
  const mp = doc.marketplace;
  if (mp !== undefined) {
    if (!mp || typeof mp !== 'object' || !simpleName(mp.name)) problems.push('marketplace.name must be a simple name');
    else {
      const source = gitSourceProblem(mp.repo);
      if (source && source !== 'file') problems.push(`marketplace.repo ${source}`);
      // The ref may ride on the repo as `#ref`; ensureMarketplace splits it off
      // before apm sees it, so an embedded ref alone is a valid declaration.
      const hash = typeof mp.repo === 'string' ? mp.repo.lastIndexOf('#') : -1;
      const embedded = hash > 0 ? mp.repo.slice(hash + 1) : '';
      if (mp.ref !== undefined && mp.ref !== '') {
        const ref = gitRefProblem(mp.ref);
        if (ref) problems.push(`marketplace.ref ${ref}`);
      } else if (!embedded) {
        problems.push('marketplace.ref must be a non-empty string (or name it as #ref in marketplace.repo)');
      } else {
        const ref = gitRefProblem(embedded);
        if (ref) problems.push(`marketplace.repo #ref ${ref}`);
      }
    }
  }
  return problems;
}
