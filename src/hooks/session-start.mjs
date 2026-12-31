import * as agent from '../agent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { secretsFile } from '../core/env.mjs';
import { buildStatus, statusLines } from '../services/status.mjs';
import { loadDomain } from '../domain/load.mjs';
import { contextSections, fitSession } from '../context-layers.mjs';
import { rawDomain } from '../domain/store.mjs';
import { startBackgroundUpdate } from '../repo-follow.mjs';
import { findWorktreeMarker, guardDenial, worktreeIdentity } from '../worktrees/identity.mjs';
import { spawnSync } from 'node:child_process';
import { loadWorktreePolicy } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { gitText } from '../core/git.mjs';
import { ensureActiveContext } from '../worktrees/lifecycle.mjs';
import { healQuestion, healSessionEdit, healSessionStart } from '../heal.mjs';
import { fail, invocation } from '../cli/output.mjs';
import { approveSkillShow, skillListing, subagentSkills } from './skill-listing.mjs';
import { teamSkillLines } from '../team-skills.mjs';
import { docsSessionLines, docsSessionsAt, scratchAt } from '../docs-redirect.mjs';
import { clonedArtifacts } from '../org-artifacts-clone.mjs';
import { real } from '../real-path.mjs';
import { HOOK_GUARDED_TOOLS, guardCategory, hookErrorLog, logHookError, readAllStdin, recordGuardBlock } from './infra.mjs';

/**
 * Count a denial for gojo metrics: time, tool and category only. The decision
 * is already made; nothing here may throw into the hook or change its answer.
 */
export function countGuardBlock(tool, args, cwd, decision) {
  try {
    const target = args?.file_path || args?.notebook_path;
    const info = agent.findWorkspace(cwd) || (target ? agent.findWorkspace(path.dirname(path.resolve(cwd || '.', String(target)))) : null);
    if (info) recordGuardBlock(info.ws, { tool, category: guardCategory(decision.reason) });
  } catch { /* the counter is best effort; the denial stands */ }
}

/** Tell the heal loop that an allowed edit touched a workspace file. Never throws. */
function noteEdit(session, args, cwd) {
  try {
    const target = args.file_path || args.notebook_path;
    if (!session || !target) return;
    const file = path.resolve(cwd, String(target));
    const info = agent.findWorkspace(path.dirname(file));
    if (info) healSessionEdit(info.ws, session, file);
  } catch { /* the edit is allowed either way */ }
}

/**
 * A managed task worktree at the end of a turn: { changedAt, reminder }.
 * changedAt is the newest uncommitted change or the HEAD commit (ms);
 * reminder is set when the task notes are older than the uncommitted changes.
 */
function worktreeAtStop(ws, cwd) {
  const id = worktreeIdentity(ws, loadDomain(ws), cwd);
  if (id?.kind !== 'worktree' || !id.managed) return { changedAt: 0, reminder: null };
  // The scratch copy of a docs session is thrown away: nobody keeps notes about it.
  if (scratchAt({ ws }, real(id.path))) return { changedAt: 0, reminder: null };
  const committed = Number(gitText(id.path, ['log', '-1', '--format=%ct'])) * 1000 || 0;
  // Not gitText: it trims, which would eat the first status column.
  const changes = (spawnSync('git', ['-C', id.path, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
  if (!changes.length) return { changedAt: committed, reminder: null };
  const newest = (files) => files.reduce((m, f) => { try { return Math.max(m, fs.statSync(f).mtimeMs); } catch { return m; } }, 0);
  const changed = newest(changes.map((l) => path.join(id.path, l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))));
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  // The marker keeps the exact notes directory name (a nested task name is not a valid agent name).
  const common = gitText(id.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const marker = findWorktreeMarker(common, id.path)?.marker ?? null;
  const dir = ensureActiveContext(ws, policy.contextRoot, id.group, id.repo, marker?.task || id.task);
  const behind = newest(fs.readdirSync(dir).map((n) => path.join(dir, n))) < changed;
  return {
    changedAt: Math.max(changed, committed),
    reminder: behind ? `Your task notes are behind your changes in ${id.agent}. Update ${path.join(dir, 'README.md')} (what changed, decisions, how to verify, PR links)${' and, for a tracked task, gojo task note <id> "<update>"'}, then finish.` : null,
  };
}

export async function agentHook(event, input) {
  const cwd = input.cwd || process.cwd();
  if (event === 'pre-tool-use') {
    const tool = input.tool_name;
    const args = input.tool_input || {};
    // Monitor runs a shell command just like Bash, so it gets the same guard.
    const decision = tool === 'Bash' || tool === 'Monitor'
      ? agent.decideBash({ command: args.command, cwd, secrets: secretsFile(), guardDenial, sharedArtifacts: clonedArtifacts })
      : agent.decideFileTool({ tool, input: args, cwd, secrets: secretsFile() });
    if (decision && !decision.ask) countGuardBlock(tool, args, cwd, decision);
    else noteEdit(tool === 'Read' ? null : input.session_id, args, cwd);
    return agent.preToolUseDecision(decision) || approveSkillShow(tool, args.command, cwd);
  }
  const info = agent.findWorkspace(cwd);
  if (!info) return null; // outside a gojo workspace the hooks do nothing
  if (event === 'subagent-start') return subagentSkills(info.ws);
  if (event === 'session-start') {
    healSessionStart(info.ws, input.session_id);
    const status = await buildStatus(info.ws, { cwd, light: true });
    // Keep followed main clones current without making the session wait: a detached, throttled refresh.
    startBackgroundUpdate(info.ws, rawDomain(info.ws) || {});
    // Each of these is extra: a problem in one must not cost the session the rest.
    const extra = (lines) => { try { return lines(); } catch { return []; } };
    const docs = extra(() => docsSessionsAt(info.ws, cwd));
    const head = [...skillListing(), ...extra(() => teamSkillLines(info.ws)), ...statusLines(status), ...extra(() => docsSessionLines(docs)), 'Rules: see the gojo section of CLAUDE.md; the gojo-workspace skill explains the layout.'];
    const text = fitSession(head, contextSections(info.ws, loadDomain(info.ws), status.here, docs));
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
  }
  if (event === 'stop') {
    if (input.stop_hook_active) return null;
    const { changedAt, reminder } = worktreeAtStop(info.ws, cwd);
    // One prompt for both, so a turn is never held up twice.
    const reasons = [reminder, healQuestion(info.ws, input.session_id, changedAt)].filter(Boolean);
    return reasons.length ? { decision: 'block', reason: reasons.join('\n\n') } : null;
  }
  return null;
}

