// gojo never uses a per-workspace Claude config home: Claude Code keeps its
// own state in ~/.claude (or CLAUDE_CONFIG_DIR), and workspace skills go to
// <workspace>/.claude/skills. A `.claude-home` shim is a leftover of the old
// container layout and is refused.
import path from 'node:path';
import fs from 'node:fs';
import { cfg } from '../core/env.mjs';
import { fail } from '../cli/output.mjs';
export function claudeHomeShimProblems(ws) {
  const problems = [];
  const dir = cfg('CLAUDE_CONFIG_DIR', '');
  if (dir && path.basename(path.resolve(dir)) === '.claude-home') {
    problems.push(`CLAUDE_CONFIG_DIR=${dir} points at a .claude-home shim; unset it (Claude Code defaults to ~/.claude)`);
  }
  if (ws && fs.existsSync(path.join(ws, '.claude-home'))) {
    problems.push(`${path.join(ws, '.claude-home')} exists; remove it (gojo does not use .claude-home)`);
  }
  return problems;
}

export function assertNoClaudeHomeShim(ws) {
  const problems = claudeHomeShimProblems(ws);
  if (problems.length) fail(problems.join('\n  '));
}
