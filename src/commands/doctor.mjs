import fs from 'node:fs';
import path from 'node:path';
import { safeDomainPath } from '../core/paths.mjs';
import { gitText, maskGitUrl, repositoryDirty } from '../core/git.mjs';
import { adoptionLeftovers, isAdoptableFolder } from '../adopt.mjs';
import { wikiNonMarkdownFiles } from '../services/adoption.mjs';
import { loadDomain, SHARED_FOLDERS, slashTrim } from '../domain/load.mjs';
import { agentsMdState } from '../agent-files.mjs';
import { HOOK_ERROR_WINDOW_DAYS, hookErrorLog, hooksHealth, recentHookErrors } from '../hooks/infra.mjs';
import { mainCloneDirs } from '../worktrees/paths.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { note, say } from '../cli/output.mjs';
import { resumeCommand, tryReadIncompleteSetup } from '../new-setup.mjs';
import { claudeHomeShimProblems } from '../host/guards.mjs';
import { claudeConfigDir, claudeSkillsDir } from '../plugins/stage.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName } from '../domain/profiles.mjs';
import { domainIgnoreRules } from '../domain/layout.mjs';
import { IGNORED_SUBMODULES_TEXT, ignoredRepositorySubmodules, sharedUntrackedText, trackedIgnoredPaths, undeclaredRepositoryGitlinks } from '../domain/workspace-git.mjs';
import { spawnSync } from 'node:child_process';
import { rawDomain, readDomainLock } from '../domain/store.mjs';
import { findOnPath, installForPlatform, mergeTools, pathWith, userToolDirs } from '../core/tools.mjs';
import { schemaDoctorRows } from '../domain/schema-files.mjs';
import { lockedRepositoryProblems, lockIdentityProblems } from '../domain/lock.mjs';
import { existingRepositoryOriginProblems, repositoryOriginProblem } from '../domain/repositories.mjs';
import { readJson } from '../core/files.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { sshAccessRows } from '../ssh/access.mjs';
import { bundleCacheRoot, bundleSourceSynced, declaredBundleSources, maskRepository } from '../mcpb-sources.mjs';
import { gatewayBase, stateDir } from '../core/env.mjs';
import { gwRunning, mcpInventory, mcpTarget } from '../mcp/control.mjs';
export function doctorWikiAndArtifacts(ws, domain, report, warnRow) {
  const wiki = domain.wiki;
  const wikiDir = safeDomainPath(ws, wiki.path, 'wiki.path');
  report(fs.existsSync(wikiDir), `wiki: ${wiki.path} (${wiki.repo ? `own repository ${maskGitUrl(wiki.repo)}` : 'folder in this workspace'})`);
  if (wiki.repo && isAdoptableFolder(wikiDir)) warnRow(`wiki: ${wiki.path}/ is not cloned yet; run gojo sync (local files are adopted, never overwritten)`);
  const nonMarkdown = wikiNonMarkdownFiles(ws, domain);
  if (nonMarkdown.length) {
    warnRow(`wiki is Markdown-only; ${nonMarkdown.length} other file(s) (put HTML in ${domain.artifacts.path}/):`);
    for (const rel of nonMarkdown.slice(0, 10)) warnRow(`  ${wiki.path}/${rel}`);
    if (nonMarkdown.length > 10) warnRow(`  ... and ${nonMarkdown.length - 10} more`);
  }
  for (const key of SHARED_FOLDERS) doctorSharedFolder(ws, domain, key, report, warnRow);
  for (const key of ['wiki', ...SHARED_FOLDERS]) {
    const entry = domain[key];
    for (const left of adoptionLeftovers(safeDomainPath(ws, entry.path, `${key}.path`))) {
      warnRow(left.kind === 'prev'
        ? `${entry.path}: your original folder was kept after adoption at ${left.path}; once the clone is checked, remove it with rm -rf '${left.path}'`
        : `${entry.path}: unfinished adoption left ${left.path}; inspect it, then remove it with rm -rf '${left.path}'`);
    }
  }
}

/** User+workspace tasks must stay on user branches, never on the team branch. */
export function doctorTaskTiers(ws, domain, warnRow) {
  if (!domain.teamName || gitText(ws, ['rev-parse', '--git-dir']) === null) return;
  const team = domain.teamName;
  if (gitText(ws, ['rev-parse', '--verify', '-q', `refs/heads/${team}`]) === null) return;
  const tracked = gitText(ws, ['ls-tree', '-r', '--name-only', `refs/heads/${team}`, '--', '.gojo/tasks/mine']);
  if (tracked) warnRow(`.gojo/tasks/mine/ is tracked on the team branch ${team}; user+workspace tasks belong on user branches only (gojo task share copies one into the workspace tier)`);
  const here = gitText(ws, ['branch', '--show-current']);
  const dir = path.join(ws, '.gojo', 'tasks', 'mine');
  if (here === team && fs.existsSync(dir) && fs.readdirSync(dir).some((n) => n.endsWith('.md'))) {
    warnRow(`.gojo/tasks/mine/ has tasks while the team branch ${team} is checked out; switch to your user branch (gojo branch) before committing`);
  }
}

/**
 * Checks for the agent guidance gojo sync maintains. An installed gojo hook that
 * cannot run is a FAIL: Claude Code treats a failing hook as non-blocking, so
 * the main-clone and credential guards would silently be off.
 */
export function doctorAgents(ws, domain, warnRow, report) {
  const md = agentsMdState(ws, domain);
  if (md !== 'current') warnRow(`CLAUDE.md gojo block is ${md}; run gojo agents-md (gojo sync does it too)`);
  const health = { workspace: hooksHealth('workspace', ws), user: hooksHealth('user', ws) };
  if (!health.workspace.present && !health.user.present) warnRow('gojo hooks are not installed, so nothing stops an agent editing a main clone; run gojo sync (or gojo hooks install)');
  for (const [scope, h] of Object.entries(health)) {
    if (h.error) report(false, h.error);
    if (!h.present) continue;
    const install = `gojo hooks install${scope === 'user' ? ' --scope user' : ''}`;
    for (const b of h.broken) report(false, `${scope} hook \`${b.command}\` cannot run (${b.reason}): main-clone and credential protections are OFF; run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    if (h.broken.length) continue;
    if (!h.complete) warnRow(`${scope} gojo hooks are incomplete (not every event is registered); run ${install}`);
    else if (h.stale.length) warnRow(`${scope} gojo hooks use a different gojo than this one (${h.stale[0]}); run ${scope === 'workspace' ? 'gojo sync or ' : ''}${install}`);
    else report(true, `${scope} gojo hooks run (${h.file})`);
  }
  const hookErrors = recentHookErrors();
  if (hookErrors.length) warnRow(`gojo hooks logged ${hookErrors.length} error(s) in the last ${HOOK_ERROR_WINDOW_DAYS} days (${hookErrorLog()}); latest: ${hookErrors.at(-1)}`);
  if (!health.user.present && mainCloneDirs(ws, domain).length) {
    warnRow('user-scope gojo hooks are not installed: Claude sessions started inside a main clone or task worktree read only user settings, so nothing guards them; run gojo hooks install --scope user');
  }
}

export function run(opts = {}) {
  const ws = opts.workspacePath || workspaceDir();
  let failures = 0;
  const rows = [];
  const report = (ok, text) => { rows.push({ level: ok ? 'ok' : 'fail', text }); if (!opts.json) note(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++; };
  const warnRow = (text) => { rows.push({ level: 'warn', text }); if (!opts.json) note(`WARN ${text}`); }; // advisory, never fails the doctor
  if (!opts.json) say(`domain doctor: ${ws}`);
  const incomplete = tryReadIncompleteSetup(ws);
  if (incomplete) warnRow(`incomplete setup: run ${resumeCommand(incomplete.name, ws)}`);
  const shim = claudeHomeShimProblems(ws);
  report(shim.length === 0, shim.length ? shim.join('; ') : 'no .claude-home shim (Claude config: ' + claudeConfigDir() + ')');
  const domain = loadDomain(ws);
  report(fs.existsSync(path.join(activeProfileDir(ws), 'gojo.json')), `profile ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
  const gitignore = fs.existsSync(path.join(ws, '.gitignore')) ? fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').split(/\r?\n/) : [];
  for (const rule of domainIgnoreRules(domain, ws)) report(gitignore.includes(rule), `.gitignore contains ${rule}`);
  const tracked = trackedIgnoredPaths(ws, domain);
  report(tracked.length === 0, tracked.length ? `${tracked.length} ignored path(s) are still tracked; untrack them before relying on ignore rules` : 'no generated local paths tracked');
  for (const [label, p] of [
    ['repositories', safeDomainPath(ws, domain.repositories.root, 'repositories.root')],
    ['docs', safeDomainPath(ws, domain.context.source, 'context.source')],
    ['worktrees', safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true)],
  ]) report(fs.existsSync(p), `${label} directory: ${p}`);
  if (ignoredRepositorySubmodules(domain)) warnRow(IGNORED_SUBMODULES_TEXT);
  for (const row of schemaDoctorRows(ws)) (row.ok ? report(true, row.text) : warnRow(row.text));
  doctorWikiAndArtifacts(ws, domain, report, warnRow);
  doctorTaskTiers(ws, domain, warnRow);
  doctorAgents(ws, domain, warnRow, report);
  if (domain.repositories.submodules && fs.existsSync(path.join(ws, '.gitmodules'))) {
    const r = spawnSync('git', ['-C', ws, 'submodule', 'status'], { encoding: 'utf8' });
    const bad = (r.stdout || '').split(/\r?\n/).filter((l) => /^[-U]/.test(l));
    report(r.status === 0 && bad.length === 0, bad.length ? `${bad.length} uninitialized/conflicted submodule(s)` : 'submodules initialized');
  } else if (fs.existsSync(path.join(ws, '.gitmodules'))) {
    report(true, 'submodule reconciliation disabled (inventory-only superproject)');
  }
  const lock = readDomainLock(ws, false);
  const lockedPaths = new Set(Object.keys(lock?.repositories || {}).map(slashTrim));
  for (const rel of undeclaredRepositoryGitlinks(ws, domain)) {
    if (domain.repositories.submodules === false) warnRow(`${rel}: submodule of a repository no longer declared; gojo publish drops it`);
    else if (lockedPaths.has(rel)) warnRow(`${rel}: submodule of a repository no longer declared; run gojo sync to unregister it (gojo publish also drops it)`);
    else warnRow(`${rel}: submodule under ${slashTrim(domain.repositories.root || 'repos')}/ that domain.json does not declare; gojo sync leaves it alone, gojo publish drops it, or remove it yourself with git rm --cached ${rel}`);
  }
  report(Boolean(lock), 'domain.lock.json exists');
  if (lock) {
    const identityProblems = lockIdentityProblems(ws, domain, lock);
    for (const problem of identityProblems) report(false, `lock ${problem}`);
    for (const problem of lockedRepositoryProblems(ws, domain, lock)) report(false, `lock ${problem}`);
    for (const item of lock.packages || []) {
      if (item.pending) warnRow(`locked package ${item.name} is pending plugin resolution; install APM (see README) and run gojo sync --update-lock, or use --no-plugins`);
      else report(!(item.source === 'apm' && !item.version) && !(item.source === 'git' && !item.commit), `locked package ${item.name}`);
    }
    if (!identityProblems.length) report(true, 'domain, profile and local assets match lock');
  }
  // With a lock, lockedRepositoryProblems has already reported origin
  // mismatches; a missing origin is informational either way.
  for (const problem of existingRepositoryOriginProblems(ws, domain)) {
    if (problem.missing || !lock) report(problem.missing, `${problem.path}: ${problem.text}`);
  }
  const profile = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
  if (profile.sync?.plugins) {
    for (const p of pluginConfig().plugins || []) {
      report(fs.existsSync(path.join(claudeSkillsDir(), p.name, 'SKILL.md')), `mandatory plugin ${p.name}`);
    }
  }
  // Declared tools: a PATH lookup only (doctor never runs a declared command).
  // Advisory, like the setup step that installs them.
  try {
    const declared = mergeTools(Array.isArray(profile.tools) ? profile.tools : [], rawDomain(ws)?.tools || []);
    const searchPath = pathWith(process.env.PATH || '', userToolDirs());
    for (const tool of declared) {
      const cmd = Array.isArray(tool?.check) && typeof tool.check[0] === 'string' ? tool.check[0] : '';
      if (!cmd || !tool.name) continue;
      const found = findOnPath(cmd, searchPath);
      if (found) report(true, `tool ${tool.name}: ${found}`);
      else warnRow(`tool ${tool.name}: ${cmd} not found; ${installForPlatform(tool.install) ? 'gojo setup --install-tools installs it' : tool.hint || 'install it'}`);
    }
  } catch { /* an invalid tools declaration is reported by gojo setup */ }
  for (const row of sshAccessRows(ws)) {
    if (row.status === 'network') warnRow(row.text);
    else report(row.status === 'ok', row.text);
  }
  // Advisory only: no network, and an invalid declaration is reported elsewhere.
  try {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    const cacheRoot = bundleCacheRoot(stateDir(), ws, activeProfileDir(ws));
    const neverSynced = declaredBundleSources(ws, manifest, domain).filter((src) => !bundleSourceSynced(cacheRoot, src));
    if (neverSynced.length) warnRow(`bundle source(s) never synced: ${neverSynced.map((src) => maskRepository(src.repository)).join(', ')}; run gojo mcp bundle sync`);
  } catch { /* an invalid bundle source declaration is reported elsewhere */ }
  if (domain.mcp.enabled) {
    const t = mcpTarget(ws);
    report(gwRunning(t), `MCP gateway ${gatewayBase()}`);
    // domain.json mcp.servers is what this workspace needs to work.
    const { rows, unknown } = mcpInventory(ws);
    for (const n of unknown) report(false, `needed MCP ${n}: environment ${activeProfileName(ws)} does not provide it`);
    for (const r of rows.filter((x) => x.needed)) {
      const why = r.unavailable ? `: unavailable here (${r.unavailable})`
        : r.configured ? '' : `: not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''} - gojo add-mcp ${r.name}`;
      report(!r.unavailable && r.configured, `needed MCP ${r.name}${why}`);
    }
  }
  if (failures) process.exitCode = 1;
  else if (!opts.json) note('all domain checks passed');
  if (opts.json) process.stdout.write(`${JSON.stringify({ ok: failures === 0, failures, warnings: rows.filter((r) => r.level === 'warn').length, workspace: ws, checks: rows }, null, 2)}\n`);
}

export function doctorSharedFolder(ws, domain, key, report, warnRow) {
  const artifacts = domain[key];
  if (!artifacts.repo) { warnRow(sharedUntrackedText(key, artifacts.path)); return; }
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  const cloned = fs.existsSync(path.join(dest, '.git'));
  report(cloned, `${key}: ${artifacts.path} (submodule ${maskGitUrl(artifacts.repo)})${cloned ? '' : isAdoptableFolder(dest) ? ' is not cloned; run gojo sync (local files are adopted, never overwritten)' : ' is not cloned; run gojo sync'}`);
  if (!cloned) return;
  const origin = repositoryOriginProblem(ws, artifacts, dest);
  if (origin?.missing) warnRow(`${artifacts.path}: ${origin.text}`);
  else if (origin) report(false, `${artifacts.path}: ${origin.text}`);
  if (!gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD'])) warnRow(`${artifacts.path} is on a detached HEAD; check out a branch before committing ${key}`);
  if (repositoryDirty(dest)) warnRow(`${artifacts.path} has uncommitted ${key}; commit and push them to share them`);
  const unpushed = Number(gitText(dest, ['rev-list', '--count', 'HEAD', '--not', '--remotes']) || 0);
  if (unpushed) warnRow(`${artifacts.path} has ${unpushed} unpushed commit(s); push them so others can fetch them`);
  if (gitText(ws, ['rev-parse', '--git-dir']) !== null) {
    // Recorded means committed in HEAD: a gitlink that is only staged (or not
    // tracked at all) still disappears for anyone who clones the workspace.
    const recorded = gitText(ws, ['ls-tree', 'HEAD', '--', artifacts.path]) || '';
    if (!recorded.startsWith('160000 ')) warnRow(`${artifacts.path} is not recorded in the workspace repository yet; run gojo publish to record it`);
  }
}
