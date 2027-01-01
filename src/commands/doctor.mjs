import fs from 'node:fs';
import path from 'node:path';
import { safeDomainPath } from '../core/paths.mjs';
import { artifactsPath } from '../domain/organization.mjs';
import { artifactsDoctorRows } from '../org-artifacts.mjs';
import { gitText, maskGitUrl, repositoryDirty } from '../core/git.mjs';
import { guardedGitText } from '../git-guard.mjs';
import { adoptionLeftovers, isAdoptableFolder } from '../adopt.mjs';
import { wikiNonMarkdownFiles } from '../services/adoption.mjs';
import { declaredRepositories, loadDomain, SHARED_FOLDERS, slashTrim } from '../domain/load.mjs';
import { agentsMdState } from '../agent-files.mjs';
import { HOOK_ERROR_WINDOW_DAYS, hookErrorLog, hooksHealth, recentHookErrors } from '../hooks/infra.mjs';
import { declaredRef, mainCloneDirs } from '../worktrees/paths.mjs';
import { loadWorktreePolicy } from '../worktrees/policy.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { note, say } from '../cli/output.mjs';
import { resumeCommand, tryReadIncompleteSetup } from '../new-setup.mjs';
import { claudeHomeShimProblems } from '../host/guards.mjs';
import { claudeConfigDir, claudeSkillsDir } from '../plugins/stage.mjs';
import { activeProfileDir, activeProfileInfo, activeProfileName, cachedGitProfile, isGitProfile, profileDeclaration } from '../domain/profiles.mjs';
import { domainIgnoreRules } from '../domain/layout.mjs';
import { IGNORED_SUBMODULES_TEXT, ignoredRepositorySubmodules, recordsLocalCommit, sharedUntrackedText, trackedIgnoredPaths, undeclaredRepositoryGitlinks } from '../domain/workspace-git.mjs';
import { spawnSync } from 'node:child_process';
import { rawDomain, readDomainLock } from '../domain/store.mjs';
import { gojoBase } from '../gojo-branch.mjs';
import { followStatusLine, followedItems, readFollowState } from '../repo-follow.mjs';
import { findOnPath, installForPlatform, mergeTools, pathWith, userToolDirs } from '../core/tools.mjs';
import { schemaDoctorRows } from '../domain/schema-files.mjs';
import { lockedRepositoryProblems, lockIdentityProblems } from '../domain/lock.mjs';
import { existingRepositoryOriginProblems, repositoryOriginProblem } from '../domain/repositories.mjs';
import { readJson } from '../core/files.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { declaredRemoteUrls, sshAccessRows } from '../ssh/access.mjs';
import { sshHostsOf } from '../ssh.mjs';
import { actionableWarningCount, offlineRequested, offlineSkipText, recordWarning } from '../diagnostics.mjs';
import { hasUserContent } from '../local-stores.mjs';
import { bundleCacheRoot, bundleSourceSynced, declaredBundleSources, maskRepository } from '../mcpb-sources.mjs';
import { cfg, gatewayBase, stateDir } from '../core/env.mjs';
import { AZ_EXTENSION, AZ_EXTENSION_COMMAND, needsAzExtension } from '../host/az-extension.mjs';
import { engineSupports, gatewayAuth, gatewayProfile, gatewayToken, gatewayTokenFile, gwRunning, headerHelperGojoScript, LONG_PROFILE_TEXT, mcpInventory, mcpTarget, profileNameTooLong, REQUIRE_TOKEN_ENV } from '../mcp/control.mjs';
import { CLAUDE_CODE_URLS_ENV, claudeCodeUrlStyleProblem, clientPlan } from '../mcp/client-state.mjs';
import { claudeDesktopConfigFile, cursorUserConfigFile, gatewayOwnedForms, readCodexServers } from '../mcp/client-servers.mjs';
import { gatewayRoutePath, PROFILE_SEGMENT_RE } from '../mcp/gateway.mjs';

/**
 * base_branch_overrides entries that no longer decide anything, because
 * domain.json declares another branch for that repository.
 */
function ineffectiveBaseOverrides(ws, domain) {
  let policy;
  try { policy = loadWorktreePolicy(ws, activeProfileDir(ws)); } catch (error) { return [`worktree policy: ${error.message}`]; }
  return mainCloneDirs(ws, domain).flatMap(({ group, repo, source }) => {
    const base = policy.baseBranchOverrides[`${group}/${repo}`];
    const declared = declaredRef(domain, group, repo);
    // A ref that is a tag or a commit leaves the choice to the policy, so its override does decide.
    return base && declared && declared !== base && gitText(source, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${declared}`])
      ? [`worktree policy: base_branch_overrides names ${base} for ${group}/${repo}, but domain.json declares ${declared} and decides; remove the override, or change ref in domain.json`]
      : [];
  });
}

/**
 * Gateway client auth: the effective setting (never a secret), an opt-out
 * warning, a running gateway on the other setting, and Claude Code entries that
 * would reach the gateway without the helper or that hold the token literally.
 */
export function doctorGatewayAuth(ws, auth, t, report, warnRow) {
  if (auth.error) { report(false, `MCP gateway auth: ${auth.error}`); return; }
  if (auth.forced) warnRow(`MCP gateway auth: ${REQUIRE_TOKEN_ENV}=0 is ignored because the gateway is not on loopback; the Bearer token is required`);
  else if (auth.optOut) warnRow(`MCP gateway auth: OFF (${REQUIRE_TOKEN_ENV}=0 opts out); any local process can call every gateway route. Unset it to require the Bearer token`);
  else report(true, `MCP gateway auth: client Bearer token required${auth.explicit ? ` (${REQUIRE_TOKEN_ENV} set)` : ' (default)'}`);
  if (t && gwRunning(t)) {
    let running = null;
    try { running = JSON.parse(t.run(['--status', '--json', ...t.controlArgs]).stdout || '{}'); } catch { /* unreadable status */ }
    const live = running?.info?.auth_required;
    if (typeof live === 'boolean' && live !== auth.required) warnRow(`MCP gateway is running with client auth ${live ? 'on' : 'off'} but this setting is ${auth.required ? 'on' : 'off'}; run gojo mcp restart`);
    else if (live === undefined && running?.running) warnRow('MCP gateway did not report its client-auth setting (older engine or it rejected the token); run gojo mcp restart');
    // A gateway serving another profile (its own health, no new probe) refuses
    // every profile URL this workspace's clients use until gojo mcp up restarts
    // it. Its name is printed only when it passes the profile name rule (C3).
    const mine = gatewayProfile(ws);
    const info = running?.info;
    if (mine && info && typeof info === 'object' && Object.hasOwn(info, 'profile') && info.profile !== mine) {
      const served = info.profile === null ? 'serves no profile'
        : typeof info.profile === 'string' && PROFILE_SEGMENT_RE.test(info.profile) ? `serves profile ${info.profile}` : 'serves another profile';
      warnRow(`MCP gateway ${served}; this workspace uses profile ${mine} (gojo mcp up restarts it)`);
    }
  }
  const file = path.join(ws, '.mcp.json');
  const doc = readJson(file, null);
  const entries = doc && typeof doc.mcpServers === 'object' && doc.mcpServers ? Object.entries(doc.mcpServers) : [];
  const base = `${gatewayBase().replace(/\/+$/, '')}/`;
  const ours = entries.filter(([, e]) => typeof e?.url === 'string' && e.url.startsWith(base));
  if (auth.required) {
    const bare = ours.filter(([, e]) => !e.headersHelper && !e.headers).map(([name]) => name);
    if (bare.length) warnRow(`.mcp.json: ${bare.join(', ')} reach the gateway without the Bearer token; run gojo mcp clients (a tracked .mcp.json is never edited: add a headersHelper using gojo mcp token --header-json --token-file <token file>)`);
  }
  doctorClaudeCodeUrls(ws, ours, report, warnRow);
  doctorClientProfiles(ws, warnRow);
  // A generated helper names this installation's gojo script; an upgrade (Homebrew)
  // can remove that path, and the helper then fails before Claude even starts.
  const stale = [];
  for (const [name, e] of ours) {
    const script = headerHelperGojoScript(e.headersHelper);
    if (script && !fs.existsSync(script)) stale.push({ name, script });
  }
  if (stale.length) {
    const scripts = [...new Set(stale.map((s) => s.script))];
    warnRow(`.mcp.json: ${stale.map((s) => s.name).join(', ')} headersHelper runs a gojo script that no longer exists (${scripts.join(', ')}); run gojo mcp clients (or gojo sync) to regenerate it`);
  }
  let token = null;
  try { token = gatewayToken(); } catch { /* unreadable token file */ }
  if (token && fs.existsSync(file)) {
    try {
      if (fs.readFileSync(file, 'utf8').includes(token)) warnRow('.mcp.json holds the gateway token literally; replace it with a headersHelper (gojo mcp clients), then rotate the token: delete ' + gatewayTokenFile() + ' and run gojo mcp restart');
    } catch { /* unreadable .mcp.json */ }
  }
}

/**
 * Claude Code's gateway address form: /profile/<profile>/mcp/<name> (default,
 * like every other client), /mcp/<name> (GOJO_MCP_CLAUDE_CODE_URLS=mcp) or the
 * deprecated /<name> alias (=legacy, for a managed allowlist that matches one
 * path segment; a reserved route name keeps the canonical form). Flags gojo's
 * entries in another form, another profile's included; only once the bundled
 * engine can write the wanted one, and only for routes Claude Code keeps (a
 * sync removes the others, it does not move them).
 */
const RESERVED_ALIAS_NAMES = new Set(['mcp', 'artifacts', 'manifest.json', 'profile']);
export function doctorClaudeCodeUrls(ws, ours, report, warnRow) {
  const raw = cfg(CLAUDE_CODE_URLS_ENV, 'profile').trim().toLowerCase();
  const problem = claudeCodeUrlStyleProblem(raw);
  if (problem) { report(false, problem); return; }
  if (!engineSupports('--client-code-urls')) return;
  const profile = gatewayProfile(ws);
  const style = raw === 'profile' && !profile ? 'mcp' : raw;
  const canonical = style === 'profile' ? `/profile/${profile}/mcp/<name>` : '/mcp/<name>';
  const wanted = style === 'legacy' ? '/<name>' : canonical;
  // Exactly what the engine's client sync writes: under legacy a reserved name
  // gets the canonical address, which is the profile form when one is served.
  const wantedPath = (name) => (style === 'legacy' && !RESERVED_ALIAS_NAMES.has(name) ? `/${name}`
    : gatewayRoutePath(name, style === 'mcp' ? null : profile));
  const kept = clientPlan(ws).servers;
  // Only entries the engine's sync owns (raw-string match), so the fix named is real.
  const prefix = gatewayBase().replace(/\/+$/, '');
  const groups = new Map();
  for (const [name, e] of ours) {
    const form = kept[name]?.['claude-code'] ? gatewayOwnedForms(name, { url: e.url }, prefix)[0] : null;
    if (!form || e.url.slice(prefix.length) === wantedPath(name)) continue;
    const label = form.form === 'legacy' ? 'the deprecated gateway address /<name>'
      : form.form === 'mcp' ? 'the gateway address /mcp/<name>'
        : form.profile === profile ? `the gateway address /profile/${profile}/mcp/<name>` : "another profile's gateway address";
    groups.set(label, [...(groups.get(label) || []), name]);
  }
  const why = style === 'profile' ? `${CLAUDE_CODE_URLS_ENV}=mcp or legacy keeps an address a managed allowlist accepts` : `${CLAUDE_CODE_URLS_ENV}=${style}`;
  for (const [label, names] of groups) {
    const [use, them] = names.length === 1 ? ['uses', 'it'] : ['use', 'them'];
    warnRow(`.mcp.json: ${names.join(', ')} ${use} ${label}; gojo mcp clients moves ${them} to ${wanted} (a tracked .mcp.json is never edited; ${why})`);
  }
}

/**
 * Cursor, Claude Desktop and Codex are shared by every workspace: after a sync
 * from a workspace on another profile, the routes this one keeps there name
 * that profile, and a gateway serving this one refuses them until gojo mcp
 * clients moves them. Only entries the engine's sync owns are looked at, and
 * the other profile is never named (C3). A profile name too long for a URL
 * segment gets its own row: its routes stay at /mcp/<name>.
 */
export function doctorClientProfiles(ws, warnRow) {
  const profile = gatewayProfile(ws);
  if (!profile) {
    if (profileNameTooLong(ws)) warnRow(LONG_PROFILE_TEXT);
    return;
  }
  const plan = clientPlan(ws);
  const base = gatewayBase();
  const read = (file) => { const s = readJson(file, null)?.mcpServers; return s && typeof s === 'object' && !Array.isArray(s) ? s : {}; };
  const clients = [['cursor', 'Cursor', () => read(cursorUserConfigFile())], ['claude-desktop', 'Claude Desktop', () => read(claudeDesktopConfigFile())],
    ['codex', 'Codex', () => readCodexServers()]];
  for (const [id, label, servers] of clients) {
    const keep = plan.clients[id]?.enabled || [];
    if (!keep.length) continue;
    const held = servers();
    const stale = keep.filter((name) => {
      const forms = Object.hasOwn(held, name) ? gatewayOwnedForms(name, held[name], base) : [];
      return forms.length > 0 && forms.every((f) => f.form === 'profile' && f.profile !== profile);
    });
    if (!stale.length) continue;
    const [point, them] = stale.length === 1 ? ['points', 'it'] : ['point', 'them'];
    warnRow(`${label}: ${stale.join(', ')} ${point} at another profile's gateway address; this workspace serves profile ${profile}, and gojo mcp clients moves ${them} to /profile/${profile}/mcp/<name>`);
  }
}

/** Whether Git ignores the path of a plain ignore rule through another line (or .git/info/exclude). */
const ignoredAnyway = (ws, rule) => !/[*?[!\\]/.test(rule)
  && guardedGitText(ws, ['check-ignore', '-q', '--', rule.replace(/^\//, '')]) !== null;

/** Ignore lines that gojo 0.42.0 introduced: a workspace last synced by an older gojo cannot have them. */
const NEW_IGNORES = new Set(['/.gojo/state/']);
/** The same for the link to an organization's artifacts: an older gojo wrote its rule with a final slash only. */
const newIgnore = (rule, lines) => NEW_IGNORES.has(rule) || lines.includes(`${rule}/`);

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
    for (const left of adoptionLeftovers(key === 'artifacts' ? artifactsPath(ws, domain) : safeDomainPath(ws, entry.path, `${key}.path`))) {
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

/**
 * The one --json document, built the same way however doctor ends:
 * {ok, failures, warnings, skipped, workspace, checks, strict: {enabled, warnings}}.
 * strict.warnings counts every actionable warning of this invocation (WARN
 * rows and warnings printed while checking), which is what --strict fails on.
 */
export function doctorDocument(ws, rows, { strict = false } = {}) {
  const failures = rows.filter((r) => r.level === 'fail').length;
  const actionable = actionableWarningCount();
  return {
    // Under strict an actionable warning makes the run fail, so ok says so too.
    ok: failures === 0 && !(strict === true && actionable > 0), failures,
    warnings: rows.filter((r) => r.level === 'warn').length,
    skipped: rows.filter((r) => r.level === 'skip').length,
    workspace: ws, checks: rows,
    strict: { enabled: strict === true, warnings: actionable },
  };
}

/**
 * --offline: a Git profile resolves without the network only from the content
 * cache of its locked commit. Anything else would clone or fetch, so offline
 * it is a SKIP plus a local FAIL. Returns null when the profile is usable.
 */
function offlineProfileProblem(ws) {
  const declaration = profileDeclaration(ws);
  if (!isGitProfile(declaration) || cachedGitProfile(ws, declaration)) return null;
  const ref = declaration.ref || 'HEAD';
  return {
    skip: `Git profile ${declaration.name}@${ref}`,
    fail: `profile ${declaration.name} is not available locally; run gojo setup online`,
  };
}

/** --offline SSH rows: every declared SSH host is a SKIP; ssh is never run. */
function offlineSshSubjects(ws) {
  const urls = rawDomain(ws) ? declaredRemoteUrls(ws) : [];
  try { if (rawDomain(ws)) urls.push(...declaredRemoteUrls(ws, { profile: true })); } catch { /* an unresolvable profile is reported elsewhere */ }
  const labels = [];
  for (const remote of sshHostsOf(urls)) {
    const label = remote.provider ? `${remote.provider.label} (${remote.host})` : remote.host;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.map((label) => `SSH ${label}`);
}

export function run(opts = {}) {
  const ws = opts.workspacePath || workspaceDir();
  const offline = offlineRequested(opts);
  let failures = 0;
  const rows = [];
  const report = (ok, text) => { rows.push({ level: ok ? 'ok' : 'fail', text }); if (!opts.json) note(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++; };
  // Advisory: never fails the doctor, but an actionable warning under --strict.
  const warnRow = (text) => { rows.push({ level: 'warn', text }); recordWarning('doctor', text); if (!opts.json) note(`WARN ${text}`); };
  // --offline: a check that needs the network is listed, never run or counted.
  const skipRow = (subject) => { const text = offlineSkipText(subject); rows.push({ level: 'skip', text }); if (!opts.json) note(text); };
  const finish = () => {
    if (failures) process.exitCode = 1;
    else if (!opts.json) note('all domain checks passed');
    if (opts.json) process.stdout.write(`${JSON.stringify(doctorDocument(ws, rows, { strict: opts.strict }), null, 2)}\n`);
  };
  if (!opts.json) say(`domain doctor: ${ws}${offline ? ' (offline)' : ''}`);
  if (offline) {
    const unavailable = offlineProfileProblem(ws);
    if (unavailable) {
      // Every other check reads the profile; resolving it here would clone or fetch.
      skipRow(unavailable.skip);
      report(false, unavailable.fail);
      finish();
      return;
    }
  }
  const incomplete = tryReadIncompleteSetup(ws);
  if (incomplete) warnRow(`incomplete setup: run ${resumeCommand(incomplete.name, ws)}`);
  const shim = claudeHomeShimProblems(ws);
  report(shim.length === 0, shim.length ? shim.join('; ') : 'no .claude-home shim (Claude config: ' + claudeConfigDir() + ')');
  const domain = loadDomain(ws);
  report(fs.existsSync(path.join(activeProfileDir(ws), 'gojo.json')), `profile ${activeProfileName(ws)} (${activeProfileInfo(ws).kind})`);
  const gitignore = fs.existsSync(path.join(ws, '.gitignore')) ? fs.readFileSync(path.join(ws, '.gitignore'), 'utf8').split(/\r?\n/) : [];
  for (const rule of domainIgnoreRules(domain, ws)) {
    // A line a newer gojo adds is no failure: not while Git ignores the path here anyway, nor before the first sync of that gojo.
    if (!gitignore.includes(rule) && ignoredAnyway(ws, rule)) warnRow(`.gitignore has no line ${rule}, though Git ignores that path here; gojo sync adds it, commit it for your team`);
    else if (!gitignore.includes(rule) && newIgnore(rule, gitignore)) warnRow(`.gitignore has no line ${rule} yet, which this gojo adds; run gojo sync, then commit .gitignore for your team`);
    else report(gitignore.includes(rule), `.gitignore contains ${rule}`);
  }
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
  for (const item of declaredRepositories(domain)) {
    const rel = slashTrim(item.path);
    if (gojoBase(path.join(ws, rel)) && recordsLocalCommit(ws, rel)) report(false, `${rel}: the workspace records a local gojo commit teammates cannot fetch; run gojo sync --commit before you push`);
  }
  for (const text of ineffectiveBaseOverrides(ws, domain)) warnRow(text);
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
  reportFollow(ws, rawDomain(ws) || {}, report, warnRow);
  if (needsAzExtension(rawDomain(ws) || {})) warnRow(`az has no ${AZ_EXTENSION} extension, which gojo finish (pull requests) and work item titles need; install it with: ${AZ_EXTENSION_COMMAND} (or gojo setup --install-tools)`);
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
  if (offline) for (const subject of offlineSshSubjects(ws)) skipRow(subject);
  else {
    for (const row of sshAccessRows(ws)) {
      if (row.status === 'network') warnRow(row.text);
      else report(row.status === 'ok', row.text);
    }
  }
  // Advisory only: no network, and an invalid declaration is reported elsewhere.
  try {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    const cacheRoot = bundleCacheRoot(stateDir(), ws, activeProfileDir(ws));
    const neverSynced = declaredBundleSources(ws, manifest, domain).filter((src) => !bundleSourceSynced(cacheRoot, src));
    if (neverSynced.length) warnRow(`bundle source(s) never synced: ${neverSynced.map((src) => maskRepository(src.repository)).join(', ')}; run gojo mcp bundle sync`);
  } catch { /* an invalid bundle source declaration is reported elsewhere */ }
  if (domain.mcp.enabled) {
    const auth = gatewayAuth();
    // An invalid GOJO_MCP_REQUIRE_TOKEN stops the gateway commands; report it instead of throwing.
    const t = auth.error ? null : mcpTarget(ws);
    doctorGatewayAuth(ws, auth, t, report, warnRow);
    if (t) report(gwRunning(t), `MCP gateway ${gatewayBase()}${t.profile ? ` (routes at /profile/${t.profile}/mcp/<name>)` : ''}`);
    // domain.json mcp.servers is what this workspace needs to work.
    const { rows, unknown } = mcpInventory(ws);
    for (const n of unknown) report(false, `needed MCP ${n}: environment ${activeProfileName(ws)} does not provide it`);
    for (const r of rows.filter((x) => x.needed)) {
      const why = r.unavailable ? `: unavailable here (${r.unavailable})`
        : r.configured ? '' : `: not configured${r.missing.length ? ` (missing ${r.missing.join(', ')})` : ''} - gojo add-mcp ${r.name}`;
      report(!r.unavailable && r.configured, `needed MCP ${r.name}${why}`);
    }
  }
  finish();
}

export function doctorSharedFolder(ws, domain, key, report, warnRow) {
  const rows = key === 'artifacts' ? artifactsDoctorRows(ws, domain) : null;
  if (rows) {
    for (const { level, text } of rows) (level === 'warn' ? warnRow(text) : report(level === 'ok', text));
    return;
  }
  const artifacts = domain[key];
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  if (!artifacts.repo) {
    // An empty local store is valid; it is only at risk once it holds something.
    if (hasUserContent(dest)) warnRow(sharedUntrackedText(key, artifacts.path));
    else report(true, `${key}: ${artifacts.path} (empty local folder)`);
    return;
  }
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

/** Main clones that follow origin: when they were last current, and why they could not be. */
function reportFollow(ws, raw, report, warnRow) {
  if (!followedItems(raw).length) return;
  const state = readFollowState(ws);
  const line = followStatusLine(ws, raw);
  const summary = state?.summary;
  if (!summary) { report(true, line); return; }
  if (summary.auth) {
    warnRow(`${line.replace(/; some fetches.*$/, '')}; fetches were refused for authentication. Load your SSH key (ssh-add; on macOS ssh-add --apple-use-keychain ~/.ssh/<key>) and run gojo repo update. A Claude session opened from the Dock often has no SSH agent`);
    return;
  }
  const age = Date.now() - Date.parse(state.lastRunAt || '');
  if (Number.isFinite(age) && age > 24 * 3600 * 1000) { warnRow(`${line}; run gojo repo update`); return; }
  report(true, line);
}
