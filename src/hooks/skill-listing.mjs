// The gojo plugin hides its skills from Claude (disable-model-invocation), so
// outside a gojo workspace Claude neither sees nor uses them. Inside one, the
// SessionStart hook lists them instead, and Claude loads the one it needs with
// `gojo skills show <name>`.
import fs from 'node:fs';
import path from 'node:path';
import { findWorkspace } from '../agent.mjs';
import { bundledSkill, bundledSkillNames, findBundledSkill, skillKind } from '../host/skills.mjs';
import { teamSkill, teamSkillLines } from '../team-skills.mjs';

/**
 * Whether the plugin this hook runs from hides its skills. Hooks that gojo
 * installed itself have no plugin root, and a plugin from before this rule shows
 * its skills to Claude: listing them again would only double them.
 */
function pluginHidesSkills(root) {
  if (!root) return false;
  try { return /^disable-model-invocation:\s*true\s*$/m.test(fs.readFileSync(path.join(root, 'skills', 'workspace', 'SKILL.md'), 'utf8')); }
  catch { return true; }
}

/** What SessionStart adds inside a workspace: each workspace skill with the command that loads it. */
export function skillListing(pluginRoot = process.env.CLAUDE_PLUGIN_ROOT) {
  if (!pluginHidesSkills(pluginRoot)) return [];
  return [
    'gojo skills for this workspace. They are not in your skill list: before you do one of these jobs, run its command as a separate call with nothing added (then it needs no approval) and follow what it prints. A skill that names another one loads it the same way.',
    ...bundledSkillNames().filter((name) => skillKind(name) === 'workspace')
      .map((name) => `- gojo skills show ${name}: ${bundledSkill(name).description.replace(' Applies only inside a gojo workspace.', '')}`),
  ];
}

/** SubagentStart: a subagent does not inherit what SessionStart said, so it gets the list itself. */
export function subagentSkills(ws) {
  const lines = [...skillListing(), ...teamSkillLines(ws)];
  return lines.length ? { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: lines.join('\n') } } : null;
}

/**
 * Let Claude run `gojo skills show <name>` without asking the user, the way it
 * loads any other skill: the command only prints text, either of a skill that
 * ships with gojo or of a team skill in this workspace (a regular file, see
 * team-skills.mjs). Skills are instructions, so src/trust.mjs lists them for
 * information only, and Claude Code loads the same files at the workspace root.
 * Only inside a workspace, and only when that is the whole command.
 */
export function approveSkillShow(tool, command, cwd) {
  const name = tool === 'Bash' ? /^gojo skills show ([\w:.-]+)$/.exec(String(command ?? ''))?.[1] : null;
  const info = name ? findWorkspace(cwd) : null;
  if (!info) return null;
  const bundled = findBundledSkill(name);
  const team = bundled ? null : teamSkill(info.ws, name);
  if (!bundled && (!team || team.hidden)) return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: bundled ? 'prints a skill that ships with gojo' : 'prints a team skill of this workspace' } };
}
