import path from 'node:path';
import fs from 'node:fs';
import { HERE } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { claudeSkillsDir } from '../plugins/stage.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { domainFile } from '../domain/store.mjs';
import { fail } from '../cli/output.mjs';
export const bundledSkillsDir = () => path.join(HERE, 'skills');

export const bundledSkillNames = () => (fs.existsSync(bundledSkillsDir())
  ? fs.readdirSync(bundledSkillsDir()).filter((n) => fs.existsSync(path.join(bundledSkillsDir(), n, 'SKILL.md')))
  : []);

/** The bundled skill meant by gojo-task-start, task-start, gojo:task-start or /gojo:task-start; null when there is none. */
export function findBundledSkill(name) {
  const wanted = `gojo-${String(name).replace(/^\/?gojo[:-]/, '')}`;
  return bundledSkillNames().includes(wanted) ? wanted : null;
}

/** A bundled skill's description, and its instructions without the frontmatter. */
export function bundledSkill(name) {
  const text = fs.readFileSync(path.join(bundledSkillsDir(), name, 'SKILL.md'), 'utf8');
  const [front, meta] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text) || ['', ''];
  return { description: /^description:\s*(.*)$/m.exec(meta)?.[1].trim() || '', body: text.slice(front.length).trim() };
}

// Skills come in two kinds. `gojo-setup` runs from the home directory and lives
// in the Claude config home. Every other bundled skill drives work *inside* a
// gojo workspace: it installs into one workspace's `.claude/skills`, into the
// gojo directory (`~/gojo`, GOJO_WORKSPACE_HOME) for sessions started there,
// or into the Claude config home (`--scope user`) for sessions that start
// inside a main clone or task worktree, where Claude Code cannot see workspace
// skills. Each gates itself on `gojo status --json`, so it stays inert outside
// a gojo workspace either way.
export const USER_SKILLS = new Set(['gojo-setup']);

export const skillKind = (name) => (USER_SKILLS.has(name) ? 'user' : 'workspace');

export const SKILL_SCOPES = ['user', 'workspace', 'directory'];

export function skillTarget(scope) {
  if (scope === 'user') return { root: claudeSkillsDir(), where: `Claude home (${claudeSkillsDir()})` };
  if (scope === 'directory') {
    const dir = workspaceHome();
    return { root: path.join(dir, '.claude', 'skills'), base: dir, where: `gojo directory (${dir})` };
  }
  const ws = workspaceDir();
  if (!fs.existsSync(domainFile(ws))) fail(`${ws} is not a gojo workspace (no domain.json); run from inside a workspace or pass --workspace`);
  return { root: path.join(ws, '.claude', 'skills'), base: ws, ws, where: `workspace (${ws})` };
}
