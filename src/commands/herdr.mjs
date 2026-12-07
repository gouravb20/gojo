import path from 'node:path';
import { installHerdr } from '../host/orca.mjs';
import { fail, say } from '../cli/output.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { loadDomain } from '../domain/load.mjs';
import { herdrClient, herdrDeclaredRepo, herdrExistingTask, herdrOpenTask, herdrPreflight, herdrRepoDeclarations, herdrSpaceRequest, isMainCheckout, reportHerdr } from '../herdr/adapters.mjs';
export async function run(opts) {
  const sub = opts.positionals[0];
  if (!sub || sub === 'install') return installHerdr();
  if (sub !== 'sync' && sub !== 'open') return fail(`unknown herdr subcommand: ${sub} (install|sync|open)`);
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  const client = await herdrClient();
  await herdrPreflight(client);
  const results = [];
  if (sub === 'sync') {
    if (opts.focus) fail('gojo herdr sync never focuses; use gojo herdr open <group> <repo> [task]');
    if (!opts.json) say(`herdr: one space per declared repository (${ws})`);
    for (const repo of herdrRepoDeclarations(ws, domain).values()) {
      const target = `${repo.group}/${repo.repo}`;
      if (!isMainCheckout(repo.source)) { results.push({ target, status: 'skipped', reason: 'not cloned (run gojo sync)' }); continue; }
      try {
        results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: false, recreate: Boolean(opts.recreate) })) });
      } catch (e) {
        results.push({ target, status: 'error', reason: e.message });
      }
    }
    return reportHerdr(results, opts);
  }
  const [, group, repoName, task] = opts.positionals;
  if (!group || !repoName) fail('usage: gojo herdr open <group> <repo> [task] [--no-focus] [--recreate] [--json]');
  const repo = herdrDeclaredRepo(ws, domain, group, repoName);
  if (task) {
    const owned = herdrExistingTask(ws, domain, repo, task);
    const target = `${group}/${repoName}:${path.basename(owned.destination)}`;
    try { results.push({ target, ...(await herdrOpenTask(client, repo, owned, opts)) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  } else {
    const target = `${group}/${repoName}`;
    try { results.push({ target, ...(await client.ensureSpace(herdrSpaceRequest(repo), { focus: opts.focus !== false, recreate: Boolean(opts.recreate) })) }); }
    catch (e) { results.push({ target, status: 'error', reason: e.message }); }
  }
  return reportHerdr(results, opts);
}
