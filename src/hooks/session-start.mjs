import * as agent from '../agent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { secretsFile } from '../core/env.mjs';
import { buildStatus, statusLines } from '../services/status.mjs';
import { loadDomain } from '../domain/load.mjs';
import { rawDomain } from '../domain/store.mjs';
import { startBackgroundUpdate } from '../repo-follow.mjs';
import { findWorktreeMarker, guardDenial, worktreeIdentity } from '../worktrees/identity.mjs';
import { spawnSync } from 'node:child_process';
import { loadWorktreePolicy } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { gitText } from '../core/git.mjs';
import { ensureActiveContext } from '../worktrees/lifecycle.mjs';
import { fail, invocation } from '../cli/output.mjs';
import { approveSkillShow, skillListing, subagentSkills } from './skill-listing.mjs';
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

export async function agentHook(event, input) {
  const cwd = input.cwd || process.cwd();
  if (event === 'pre-tool-use') {
    const tool = input.tool_name;
    const args = input.tool_input || {};
    // Monitor runs a shell command just like Bash, so it gets the same guard.
    const decision = tool === 'Bash' || tool === 'Monitor'
      ? agent.decideBash({ command: args.command, cwd, secrets: secretsFile(), guardDenial })
      : agent.decideFileTool({ tool, input: args, cwd, secrets: secretsFile() });
    if (decision && !decision.ask) countGuardBlock(tool, args, cwd, decision);
    return agent.preToolUseDecision(decision) || approveSkillShow(tool, args.command, cwd);
  }
  const info = agent.findWorkspace(cwd);
  if (!info) return null; // outside a gojo workspace the hooks do nothing
  if (event === 'subagent-start') return subagentSkills();
  if (event === 'session-start') {
    const status = await buildStatus(info.ws, { cwd, light: true });
    // Keep followed main clones current without making the session wait: a detached, throttled refresh.
    startBackgroundUpdate(info.ws, rawDomain(info.ws) || {});
    const text = [...skillListing(), ...statusLines(status), 'Rules: see the gojo section of CLAUDE.md; the gojo-workspace skill explains the layout.'].join('\n');
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } };
  }
  if (event === 'stop') {
    if (input.stop_hook_active) return null;
    const domain = loadDomain(info.ws);
    const id = worktreeIdentity(info.ws, domain, cwd);
    if (id?.kind !== 'worktree' || !id.managed) return null;
    // Not gitText: it trims, which would eat the first status column.
    const changes = (spawnSync('git', ['-C', id.path, 'status', '--porcelain'], { encoding: 'utf8' }).stdout || '').split('\n').filter(Boolean);
    if (!changes.length) return null;
    const newest = (files) => files.reduce((m, f) => { try { return Math.max(m, fs.statSync(f).mtimeMs); } catch { return m; } }, 0);
    const changed = newest(changes.map((l) => path.join(id.path, l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))));
    const policy = loadWorktreePolicy(info.ws, activeProfileDir(info.ws));
    // The marker keeps the exact notes directory name (a nested task name is not a valid agent name).
    const common = gitText(id.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const marker = findWorktreeMarker(common, id.path)?.marker ?? null;
    const dir = ensureActiveContext(info.ws, policy.contextRoot, id.group, id.repo, marker?.task || id.task);
    if (newest(fs.readdirSync(dir).map((n) => path.join(dir, n))) >= changed) return null;
    return { decision: 'block', reason: `Your task notes are behind your changes in ${id.agent}. Update ${path.join(dir, 'README.md')} (what changed, decisions, how to verify, PR links)${' and, for a tracked task, gojo task note <id> "<update>"'}, then finish.` };
  }
  return null;
}

