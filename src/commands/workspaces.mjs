import path from 'node:path';
import { gojoSettingsFile, readGojoSettings, updateGojoSettings } from '../core/settings.mjs';
import { activateWorkspace, findWorkspace, registerWorkspace, removeWorkspace, workspaceContaining, workspaceEntries } from '../workspaces.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { organizationFolders } from '../core/home.mjs';
import { onDiskSpelling } from '../core/paths.mjs';
import { currentDirectory, resolveWorkspace, samePlace, sourceLabel, warnWorkspaceOverride, workspaceDir, workspaceLabel } from '../core/workspace.mjs';
import { rawDomain } from '../domain/store.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
export function run(opts) {
  const sub = opts.positionals[0] || 'list';
  const settings = readGojoSettings();
  if (sub === 'list') {
    const entries = workspaceEntries(settings);
    say(`workspaces (${entries.length})`);
    const active = workspaceDir();
    const organizations = organizationFolders(entries);
    for (const entry of entries) {
      const domain = rawDomain(entry.path);
      const marker = path.resolve(active) === path.resolve(entry.path) ? '*' : ' ';
      const team = domain?.teamName || entry.teamName || '-';
      const missing = domain ? '' : '  (missing domain.json)';
      const current = settings.workspace && path.resolve(settings.workspace) === path.resolve(entry.path) ? '  [default]' : '';
      const organization = organizations.find((folder) => samePlace(folder.dir, path.dirname(entry.path)));
      const inside = organization ? `  (organization ${organization.name})` : '';
      note(`${marker} ${entry.name.padEnd(20)} ${team.padEnd(20)} ${entry.path}${current}${inside}${missing}`);
    }
    if (!entries.length) note('none registered; gojo new [name] creates and registers one');
    note(`registry: ${gojoSettingsFile()}`);
    if (process.env.GOJO_WORKSPACE) note(`override: GOJO_WORKSPACE=${process.env.GOJO_WORKSPACE} (environment)`);
    const effective = resolveWorkspace();
    note(`effective: ${workspaceLabel(effective.dir)} (${sourceLabel(effective)})`);
    return;
  }
  try {
    if (sub === 'use' || sub === 'switch') {
      const selector = opts.positionals[1];
      if (!selector) fail('usage: gojo workspaces use <name|path>');
      const entry = findWorkspace(settings, selector);
      if (!entry) fail(`unknown workspace '${selector}'; run gojo workspaces list`);
      if (!rawDomain(entry.path)) fail(`${entry.path} has no domain.json; register another path or restore the workspace`);
      updateGojoSettings((current) => activateWorkspace(current, selector));
      refreshArtifactsMap();
      say(`active workspace: ${entry.name}`);
      note(`team: ${rawDomain(entry.path)?.teamName || '(not set)'}`);
      note(`path: ${entry.path}`);
      warnWorkspaceOverride(entry.path);
      const cwd = currentDirectory();
      const inside = cwd ? workspaceContaining(cwd, workspaceEntries(settings)) : null;
      if (inside && path.resolve(inside.path) !== path.resolve(entry.path)) {
        note(`note: this directory is in ${inside.name || path.basename(inside.path)}, so commands run here still use ${inside.name || path.basename(inside.path)}`);
      }
      return;
    }
    if (sub === 'add' || sub === 'register') {
      const name = opts.positionals[1];
      const dir = opts.positionals[2];
      if (!name || !dir) fail('usage: gojo workspaces add <name> <path>');
      const resolved = onDiskSpelling(dir);
      const domain = rawDomain(resolved);
      if (!domain) fail(`${resolved} has no domain.json; only existing workspaces can be registered`);
      updateGojoSettings((current) => registerWorkspace(current, { name, directory: resolved, teamName: domain.teamName }, { activate: false }));
      refreshArtifactsMap(); // a running gateway serves its artifacts from now on
      note(`registered ${name}: ${resolved} (files unchanged)`);
      note(`switch with: gojo workspaces use ${name}`);
      return;
    }
    if (sub === 'remove' || sub === 'forget') {
      const selector = opts.positionals[1];
      if (!selector) fail('usage: gojo workspaces remove <name|path>');
      const entry = findWorkspace(settings, selector);
      updateGojoSettings((current) => removeWorkspace(current, selector));
      refreshArtifactsMap();
      note(`forgot ${entry.name}: ${entry.path} (files were not deleted)`);
      return;
    }
    fail('usage: gojo workspaces [list] | use <name|path> | add <name> <path> | remove <name|path>');
  } catch (e) { fail(e.message); }
}
