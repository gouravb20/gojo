// Publish the workspace as a Git superproject (declared repos as submodule gitlinks). Dry run unless --apply/--push.
import path from 'node:path';
import fs from 'node:fs';
import { workspaceDir } from '../core/workspace.mjs';
import { declaredRepositories, loadDomain, SHARED_FOLDERS } from '../domain/load.mjs';
import { readDomainLock } from '../domain/store.mjs';
import { domainAssetLocks } from '../domain/lock.mjs';
import { activeProfileDir, activeProfileInfo } from '../domain/profiles.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { gitText, maskDeepUrls } from '../core/git.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { formerLinkText } from '../org-artifacts.mjs';
import { artifactsBranch } from '../domain/workspace-git.mjs';
import { domainIgnoreRules } from '../domain/layout.mjs';
export async function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = loadDomain(ws);
  const sp = await import('../superproject.mjs');
  const lock = readDomainLock(ws, false);
  const assetPaths = new Set(['.gojo/worktree-policy.json', '.gojo/mcp/catalog.json']);
  for (const asset of domainAssetLocks(ws, domain)) assetPaths.add(asset.path);
  const info = activeProfileInfo(ws);
  if (info.kind === 'workspace') assetPaths.add(path.relative(ws, activeProfileDir(ws)).split(path.sep).join('/'));
  else if (info.kind === 'home') warn('profile comes from this machine (home); consumers of the published workspace will not have it');
  // Workspace tasks are team state. User+workspace tasks belong to user
  // branches only, so they are staged only while a user branch is checked out.
  assetPaths.add('.gojo/tasks/workspace');
  // Heal proposals are team state too; a legacy .claude/heal stays local.
  assetPaths.add('.gojo/heal');
  // The shared context folder (`context`, or `docs` in older workspaces).
  assetPaths.add(domain.context.source);
  const publishBranch = gitText(ws, ['branch', '--show-current']);
  if (publishBranch && domain.teamName && publishBranch !== domain.teamName) assetPaths.add('.gojo/tasks/mine');
  const declared = declaredRepositories(domain);
  for (const key of SHARED_FOLDERS) {
    const entry = domain[key];
    if (!entry.repo) continue;
    // Shared folders are published at the clone's current commit, never a lock
    // pin. The tasks clone sits on a user branch, so it pins the shared branch.
    const former = key === 'artifacts' && formerLinkText(ws, null, domain);
    if (former) fail(former);
    const dest = safeDomainPath(ws, entry.path, `${key}.path`);
    const branch = entry.ref || (fs.existsSync(path.join(dest, '.git'))
      ? (key === 'tasks' ? artifactsBranch(dest, null) : gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD']))
      : null);
    declared.push({ path: entry.path, repo: entry.repo, ...(branch ? { ref: branch } : {}), pin: 'head', ...(key === 'tasks' ? { pinRef: branch } : {}) });
  }
  const plan = sp.planSuperproject({
    ws, declared, repositoriesRoot: domain.repositories.root, lock,
    assetPaths: [...assetPaths], submodulesMode: domain.repositories.submodules !== false,
    teamName: domain.teamName || null, branchTarget: opts.branch || null, origin: opts.origin || '',
    forceOrigin: Boolean(opts.forceOrigin), skipUncloned: Boolean(opts.skipUncloned),
    resolveRemote: Boolean(opts.resolveRemote), ignoreRules: domainIgnoreRules(domain, ws) });
  // Defense in depth: mask every URL that reaches stdout/stderr, even when
  // the planner already redacted its output.
  const writeJsonResult = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const safePlan = maskDeepUrls(plan);
  if (!opts.json) process.stdout.write(`${sp.formatPlan(safePlan)}\n`);
  for (const warning of safePlan.warnings) warn(warning);
  if (!safePlan.ok) {
    if (opts.json) writeJsonResult(safePlan);
    for (const problem of safePlan.blocking) process.stderr.write(`error: ${problem}\n`);
    process.exitCode = 1;
    return;
  }
  if (!opts.apply && !opts.push) {
    const trailer = 'dry run: nothing was changed. Add --apply to commit locally, --push to also push.';
    if (opts.json) {
      writeJsonResult(safePlan);
      process.stderr.write(`  ${trailer}\n`);
    } else note(trailer);
    return;
  }
  const mode = opts.push ? 'push' : 'apply';
  let report;
  try {
    report = sp.applySuperproject(ws, plan, { push: Boolean(opts.push) });
  } catch (err) {
    if (!opts.json) throw err;
    const failed = maskDeepUrls({
      committed: false, commit: null, ...err?.publishReport, mode, ok: false, pushed: false, error: err instanceof Error ? err.message : String(err) });
    writeJsonResult(failed);
    process.stderr.write(`error: ${failed.error}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.json) writeJsonResult(maskDeepUrls({ ...report, mode, ok: true }));
  else {
    say(report.commit ? `committed ${String(report.commit).slice(0, 12)} on ${report.branch}` : 'superproject already up to date');
    if (opts.push) note(report.pushed ? `pushed ${plan.targetBranch || report.branch} to origin` : 'not pushed');
  }
}
