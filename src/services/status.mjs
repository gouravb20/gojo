import fs from 'node:fs';
import path from 'node:path';
import { workspaceDir, workspaceLabel } from '../core/workspace.mjs';
import { domainFile, rawDomain, readDomainLock } from '../domain/store.mjs';
import { fail } from '../cli/output.mjs';
import { loadDomain, normalizeRepo, slashTrim } from '../domain/load.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { settingsUsername } from '../core/settings.mjs';
import { VERSION } from '../core/env.mjs';
import { gitText } from '../core/git.mjs';
import { activeProfileName } from '../domain/profiles.mjs';
import { resumeCommand, tryReadIncompleteSetup } from '../new-setup.mjs';
import { groupedWorktrees, worktreeIdentity } from '../worktrees/identity.mjs';
import { lockedRepositoryProblems, lockIdentityProblems } from '../domain/lock.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { taskContext } from '../tasks/state.mjs';
import { gwRunning, mcpInventory, mcpTarget } from '../mcp/control.mjs';
import { haveCmd } from '../plugins/stage.mjs';
import { agentsMdState } from '../agent-files.mjs';
import { hooksState } from '../hooks/infra.mjs';
export function requireWorkspace(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run gojo from inside one or pass --workspace`);
  return ws;
}

/** One object describing the workspace, the current directory, drift, tasks and MCP health. */
export async function buildStatus(ws, { cwd = process.cwd(), light = false } = {}) {
  const domain = loadDomain(ws);
  const raw = rawDomain(ws) || {};
  const ident = workspaceIdentity(raw, { username: settingsUsername() });
  const status = {
    gojo: VERSION,
    workspace: {
      name: workspaceLabel(ws), path: ws, team: ident.teamName, branch: gitText(ws, ['branch', '--show-current']) || null,
      profile: activeProfileName(ws), username: ident.username, userBranch: ident.userBranch } };
  const incomplete = tryReadIncompleteSetup(ws);
  status.setup = incomplete
    ? { complete: false, resume: resumeCommand(incomplete.name, ws) }
    : { complete: true, resume: null };
  try { status.here = worktreeIdentity(ws, domain, cwd); } catch { status.here = null; }
  const lock = readDomainLock(ws, false);
  const problems = lock ? [...lockIdentityProblems(ws, domain, lock), ...lockedRepositoryProblems(ws, domain, lock)] : [];
  status.lock = { present: Boolean(lock), ok: Boolean(lock) && problems.length === 0, problems };
  status.repositories = (domain.repositories.items || []).map(normalizeRepo).map((item) => {
    const dest = safeDomainPath(ws, item.path, 'repository path');
    const cloned = fs.existsSync(path.join(dest, '.git'));
    const commit = cloned ? gitText(dest, ['rev-parse', 'HEAD']) : null;
    const locked = lock?.repositories?.[slashTrim(item.path)]?.commit || null;
    return {
      path: item.path, ref: item.ref || null, description: item.description || null, cloned,
      branch: cloned ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: cloned ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      commit, locked, drift: Boolean(commit && locked && commit !== locked) };
  });
  status.worktrees = groupedWorktrees(ws, domain).map((g) => ({
    group: g.group, repo: g.repo, declared: g.declared,
    worktrees: g.worktrees.map((w) => ({ ...w, dirty: light ? undefined : Boolean(gitText(path.resolve(ws, w.path), ['status', '--porcelain'])) })) }));
  status.tasks = { active: [], open: 0 };
  try {
    const T = await import('../tasks.mjs');
    const ctx = taskContext({ workspacePath: ws });
    const mine = T.loadTasks(ctx.roots).tasks.filter((t) => t.assignee === ctx.username && T.OPEN_STATES.includes(t.state));
    status.tasks = {
      open: mine.length,
      active: mine.filter((t) => t.state === 'working').map((t) => ({ id: t.id, title: t.title, scope: t.scope, repos: t.repos || [], branch: t.branch || t.id })) };
  } catch { /* no task tiers here */ }
  if (domain.mcp.enabled) {
    let rows = []; let unknown = [];
    try { ({ rows, unknown } = mcpInventory(ws)); } catch { /* inventory unavailable */ }
    const needed = rows.filter((r) => r.needed);
    status.mcp = {
      enabled: true, needed: needed.map((r) => r.name), unknown,
      missing: needed.filter((r) => r.unavailable || !r.configured).map((r) => r.name),
      gateway: light ? null : (() => { try { return gwRunning(mcpTarget(ws)); } catch { return false; } })() };
  } else status.mcp = { enabled: false, needed: [], unknown: [], missing: [], gateway: null };
  if (!light) status.herdr = { installed: haveCmd('herdr') };
  status.agents = {
    claudeMd: agentsMdState(ws, domain),
    hooks: { workspace: hooksState('workspace', ws), user: hooksState('user', ws) } };
  return status;
}

/** A few lines for a human or an agent's session context. */
export function statusLines(s) {
  const lines = [`gojo ${s.gojo} workspace ${s.workspace.name} (${s.workspace.path})${s.workspace.team ? `, team ${s.workspace.team}` : ''}${s.workspace.branch ? `, branch ${s.workspace.branch}` : ''}`];
  const h = s.here;
  if (!h) lines.push('here: outside any known repository of this workspace');
  else if (h.kind === 'main') lines.push(`here: ${h.agent} - READ-ONLY main clone. Do not edit or commit here; run: gojo worktree create ${h.group} ${h.repo} <task>`);
  else if (h.kind === 'worktree') lines.push(`here: ${h.agent} (task worktree, branch ${h.branch || 'detached'})`);
  else lines.push(`here: ${h.agent} (workspace root)`);
  lines.push(s.lock.present ? (s.lock.ok ? 'lock: ok' : `lock: DRIFT (${s.lock.problems.length}) - ${s.lock.problems.slice(0, 3).join('; ')}${s.lock.problems.length > 3 ? '; ...' : ''}. Ask the user before gojo sync --update-lock`) : 'lock: none (domain.lock.json missing)');
  if (s.setup && !s.setup.complete) lines.push(`setup: INCOMPLETE - run ${s.setup.resume}`);
  const trees = s.worktrees.reduce((n, g) => n + g.worktrees.length, 0);
  lines.push(`repositories: ${s.repositories.length} declared, ${s.repositories.filter((r) => !r.cloned).length} not cloned; task worktrees: ${trees}`);
  if (s.tasks.active.length) lines.push(`active tasks: ${s.tasks.active.map((t) => `${t.id} "${t.title}"${t.repos.length ? ` [${t.repos.join(', ')}]` : ''}`).join('; ')}`);
  if (s.mcp.enabled) lines.push(`mcp: ${s.mcp.needed.length} needed${s.mcp.missing.length ? `, MISSING ${s.mcp.missing.join(', ')} (gojo mcps missing; the user enters credentials)` : ', none missing'}${s.mcp.gateway === null ? '' : `, gateway ${s.mcp.gateway ? 'up' : 'down'}`}`);
  return lines;
}
