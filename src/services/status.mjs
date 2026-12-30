import fs from 'node:fs';
import path from 'node:path';
import { samePlace, workspaceDir, workspaceLabel } from '../core/workspace.mjs';
import { domainFile, rawDomain, readDomainLock } from '../domain/store.mjs';
import { fail, softly } from '../cli/output.mjs';
import { loadDomain, normalizeRepo, slashTrim } from '../domain/load.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { settingsUsername } from '../core/settings.mjs';
import { VERSION } from '../core/env.mjs';
import { gitText } from '../core/git.mjs';
import { activeProfileName } from '../domain/profiles.mjs';
import { resumeCommand, tryReadIncompleteSetup } from '../new-setup.mjs';
import { groupedWorktrees, worktreeIdentity } from '../worktrees/identity.mjs';
import { lockedRepositoryProblems, lockIdentityProblems } from '../domain/lock.mjs';
import { contentCommit } from '../gojo-branch.mjs';
import { followStatusLine, isFollowed } from '../repo-follow.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { taskContext } from '../tasks/state.mjs';
import { taskRecordFiles } from '../domain/local-state.mjs';
import { listTaskRecords, readTaskRecord } from '../tasks/record.mjs';
import { taskLifecycle } from '../tasks/lifecycle.mjs';
import { gwRunning, mcpInventory, mcpTarget } from '../mcp/control.mjs';
import { haveCmd } from '../plugins/stage.mjs';
import { agentsMdState } from '../agent-files.mjs';
import { hooksState } from '../hooks/infra.mjs';
import { healStatus } from '../heal.mjs';
import { openDocsSessions } from '../docs-sessions.mjs';
import { artifactsStatusLine } from '../org-artifacts.mjs';
export function requireWorkspace(opts) {
  const ws = opts.workspacePath || workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run gojo from inside one or pass --workspace`);
  return ws;
}

/** How many finished tasks `status.tasks.completed` lists (newest first). */
export const COMPLETED_TASKS_SHOWN = 10;

/** Per-repository lifecycle of a task, as status reports it (local record data only). */
function repositoryStatus(life) {
  return life.repos.map((r) => ({
    ref: r.ref, lifecycle: r.lifecycle, published: r.published, pr: r.pr,
    pushedAt: r.pushedAt, prCreatedAt: r.prCreatedAt, linkedAt: r.linkedAt, readyAt: r.readyAt,
    mergedAt: r.mergedAt, cleanedAt: r.cleanedAt, tests: r.tests }));
}

/** What a worktree session needs from its task record: position, merge order, siblings, lifecycle. */
function currentTask(ws, record, here) {
  const order = record.mergeOrder?.length ? record.mergeOrder : record.repos.map((r) => r.ref);
  const repos = record.repos.map((r) => ({ ref: r.ref, path: path.resolve(ws, r.path) }));
  const mine = repos.find((r) => r.ref === `${here.group}/${here.repo}`) || repos.find((r) => path.resolve(r.path) === path.resolve(here.path)) || null;
  const at = mine ? order.indexOf(mine.ref) : -1;
  const life = taskLifecycle(record);
  const repositories = repositoryStatus(life);
  return {
    id: record.id, title: record.title || '', url: record.workItem?.url || null,
    ref: mine?.ref || `${here.group}/${here.repo}`, position: at >= 0 ? at + 1 : null, total: order.length,
    mergeOrder: order, siblings: repos.filter((r) => r !== mine && fs.existsSync(r.path)),
    branch: record.branch, status: record.status || null, created: life.created, updated: life.updated,
    lifecycle: life.state, counts: life.counts, firstPrAt: life.firstPrAt, mergedAt: life.mergedAt, cleanedAt: life.cleanedAt,
    repositoryStatus: repositories, repository: repositories.find((r) => r.ref === (mine?.ref || `${here.group}/${here.repo}`)) || null,
  };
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
    const commit = cloned ? contentCommit(dest) : null;
    const locked = lock?.repositories?.[slashTrim(item.path)]?.commit || null;
    return {
      path: item.path, ref: item.ref || null, description: item.description || null, cloned,
      branch: cloned ? gitText(dest, ['branch', '--show-current']) || null : null,
      dirty: cloned ? Boolean(gitText(dest, ['status', '--porcelain'])) : null,
      commit, locked, drift: Boolean(commit && locked && commit !== locked && !isFollowed(domain, item.path)) };
  });
  // Main clones that follow origin: the last run's result, no Git call here.
  status.follow = followStatusLine(ws, raw);
  status.worktrees = groupedWorktrees(ws, domain).map((g) => ({
    group: g.group, repo: g.repo, declared: g.declared,
    worktrees: g.worktrees.map((w) => ({ ...w, dirty: light ? undefined : Boolean(gitText(path.resolve(ws, w.path), ['status', '--porcelain'])) })) }));
  // Cross-repo task records (gojo start) are the current model; the older
  // task tiers stay readable under `legacy` for workspaces that still use them.
  status.tasks = { active: [], completed: [], completedTotal: 0, legacy: [], invalid: 0, open: 0 };
  let all = [];
  try { all = softly(() => listTaskRecords(ws, { strict: false })); } catch { all = []; }
  status.tasks.invalid = Math.max(0, taskRecordFiles(ws).length - all.length);
  // The lifecycle projection is pure and local: no gh or az call happens here.
  const rows = all.map((r) => ({ r, life: taskLifecycle(r) }));
  const records = rows.filter(({ r }) => r.status !== 'merged');
  status.tasks.active = records.map(({ r, life }) => ({
    id: r.id, ...(r.kind ? { kind: r.kind } : {}), title: r.title || '', branch: r.branch, status: r.status, url: r.workItem?.url || null,
    repos: r.repos.map((x) => x.ref), mergeOrder: r.mergeOrder?.length ? r.mergeOrder : r.repos.map((x) => x.ref),
    created: life.created, updated: life.updated, lifecycle: life.state, repositoryStatus: repositoryStatus(life) }));
  const done = rows.filter(({ r }) => r.status === 'merged')
    .sort((a, b) => String(b.life.updated || b.life.cleanedAt || '').localeCompare(String(a.life.updated || a.life.cleanedAt || '')));
  status.tasks.completedTotal = done.length;
  status.tasks.completed = done.slice(0, COMPLETED_TASKS_SHOWN).map(({ r, life }) => ({
    id: r.id, title: r.title || '', branch: r.branch, url: r.workItem?.url || null, repos: r.repos.map((x) => x.ref),
    created: life.created, updated: life.updated, lifecycle: life.state, mergedAt: life.mergedAt, cleanedAt: life.cleanedAt }));
  status.tasks.open = records.length;
  try {
    const T = await import('../tasks.mjs');
    const ctx = taskContext({ workspacePath: ws });
    const mine = T.loadTasks(ctx.roots).tasks.filter((t) => t.assignee === ctx.username && T.OPEN_STATES.includes(t.state));
    status.tasks.legacy = mine.filter((t) => t.state === 'working').map((t) => ({ id: t.id, title: t.title, scope: t.scope, repos: t.repos || [], branch: t.branch || t.id }));
    status.tasks.open += status.tasks.legacy.length;
  } catch { /* no task tiers here */ }
  status.task = null;
  // Open docs sessions (gojo docs), each with absolute paths; `here` marks the one this directory is in.
  const at = status.here?.path ? path.resolve(status.here.path) : null;
  status.docs = openDocsSessions(ws).map((s) => ({ ...s, here: Boolean(at) && [s.worktree, ...(s.scratch ? s.repos.map((r) => r.code) : [])].some((dir) => samePlace(dir, at)) }));
  const inDocs = status.docs.some((s) => s.here);
  if (!inDocs && status.here?.kind === 'worktree' && status.here.taskId) {
    let record = null;
    try { record = softly(() => readTaskRecord(ws, String(status.here.taskId))); } catch { record = null; }
    if (record) status.task = currentTask(ws, record, status.here);
  }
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
  status.heal = healStatus(ws);
  try { status.artifacts = artifactsStatusLine(ws, domain); } catch { status.artifacts = null; }
  status.agents = {
    claudeMd: agentsMdState(ws, domain),
    hooks: { workspace: hooksState('workspace', ws), user: hooksState('user', ws) } };
  return status;
}

/** A few lines for a human or an agent's session context. */
export function statusLines(s) {
  const lines = [`gojo ${s.gojo} workspace ${s.workspace.name} (${s.workspace.path})${s.workspace.team ? `, team ${s.workspace.team}` : ''}${s.workspace.branch ? `, branch ${s.workspace.branch}` : ''}`];
  const h = s.here;
  const docs = s.docs || [];
  const session = docs.find((d) => d.here);
  if (session) {
    lines.push(`here: docs session ${session.id} (${h.kind === 'docs' ? 'the worktree of the workspace repository its docs are in' : 'a scratch copy of the code; it is never pushed'})`);
  } else if (s.task) {
    const t = s.task;
    lines.push(`task ${t.id}${t.title ? ` "${t.title}"` : ''}${t.url ? ` - ${t.url}` : ''}`);
    const order = t.mergeOrder.length ? `merge order ${t.mergeOrder.join(' -> ')}` : 'no merge order recorded';
    lines.push(`here: ${t.ref} (${t.position ? `${t.position} of ${t.total}; ` : ''}${order})`);
    if (t.siblings.length) {
      const width = Math.max(...t.siblings.map((r) => r.ref.length));
      lines.push('sibling worktrees (you may edit these; never edit repos/):');
      for (const r of t.siblings) lines.push(`  ${r.ref.padEnd(width)}  ${r.path}`);
    }
    if (t.lifecycle) lines.push(`lifecycle: ${t.lifecycle} (${t.counts.withPr} of ${t.counts.total} PRs recorded, ${t.counts.merged} merged, ${t.counts.cleaned} cleaned up)`);
    lines.push(`ship with: gojo finish ${t.id} (dry run), then gojo finish ${t.id} --apply after the user confirms`);
  } else if (!h) lines.push('here: outside any known repository of this workspace');
  else if (h.kind === 'main') lines.push(`here: ${h.agent} - READ-ONLY main clone. Do not edit or commit here; run: gojo worktree create ${h.group} ${h.repo} <task>`);
  else if (h.kind === 'worktree') lines.push(`here: ${h.agent} (task worktree, branch ${h.branch || 'detached'})`);
  else if (h.kind === 'docs') lines.push(`here: ${h.agent} (docs worktree of the workspace repository)`);
  else lines.push(`here: ${h.agent} (workspace root)`);
  lines.push(s.lock.present ? (s.lock.ok ? 'lock: ok' : `lock: DRIFT (${s.lock.problems.length}) - ${s.lock.problems.slice(0, 3).join('; ')}${s.lock.problems.length > 3 ? '; ...' : ''}. Ask the user before gojo sync --update-lock`) : 'lock: none (domain.lock.json missing)');
  if (s.follow) lines.push(s.follow);
  if (s.setup && !s.setup.complete) lines.push(`setup: INCOMPLETE - run ${s.setup.resume}`);
  const trees = s.worktrees.reduce((n, g) => n + g.worktrees.length, 0);
  lines.push(`repositories: ${s.repositories.length} declared, ${s.repositories.filter((r) => !r.cloned).length} not cloned; task worktrees: ${trees}`);
  // A docs session has a line of its own, unless its worktree is gone.
  const active = s.tasks.active.filter((t) => !docs.some((d) => d.id === t.id));
  if (active.length) lines.push(`active tasks: ${active.map((t) => `${t.id}${t.title ? ` "${t.title}"` : ''}${t.repos.length ? ` [${t.repos.join(', ')}]` : ''}${t.lifecycle && t.lifecycle !== 'active' ? ` (${t.lifecycle})` : ''}`).join('; ')}`);
  if (docs.length) lines.push(`docs sessions: ${docs.map((d) => `${d.id} [${d.repos.map((r) => r.ref).join(', ')}]${d.scratch ? ' (scratch)' : ''}`).join('; ')} - send them with gojo docs finish`);
  if (s.tasks.completedTotal) lines.push(`completed tasks: ${s.tasks.completedTotal}${s.tasks.completed.length ? ` (latest ${s.tasks.completed.slice(0, 3).map((t) => t.id).join(', ')})` : ''}`);
  if (s.tasks.legacy?.length) lines.push(`legacy tasks: ${s.tasks.legacy.map((t) => `${t.id} "${t.title}"${t.repos.length ? ` [${t.repos.join(', ')}]` : ''}`).join('; ')}`);
  if (s.tasks.invalid) lines.push(`task records: ${s.tasks.invalid} unreadable - fix or remove them in .gojo/state/tasks (older ones: .gojo/context/tasks)`);
  if (s.artifacts) lines.push(s.artifacts);
  if (s.heal?.pending) lines.push(`heal: ${s.heal.pending} proposal${s.heal.pending === 1 ? '' : 's'} waiting for the user's decision (gojo-heal skill)`);
  if (s.mcp.enabled) lines.push(`mcp: ${s.mcp.needed.length} needed${s.mcp.missing.length ? `, MISSING ${s.mcp.missing.join(', ')} (gojo mcps missing; the user enters credentials)` : ', none missing'}${s.mcp.gateway === null ? '' : `, gateway ${s.mcp.gateway ? 'up' : 'down'}`}`);
  return lines;
}
