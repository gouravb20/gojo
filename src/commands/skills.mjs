import fs from 'node:fs';
import path from 'node:path';
import { bundledSkill, bundledSkillNames, bundledSkillsDir, findBundledSkill, SKILL_SCOPES, skillKind, skillTarget } from '../host/skills.mjs';
import { findWorkspace } from '../agent.mjs';
import { fail, invocation, note, say } from '../cli/output.mjs';
import { plainLine } from '../context-layers.mjs';
import { teamSkill, teamSkills } from '../team-skills.mjs';
import { VERSION } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { claudeSkillsDir } from '../plugins/stage.mjs';
import { currentDirectory, workspaceDir } from '../core/workspace.mjs';
import { domainFile } from '../domain/store.mjs';
import { assertNoClaudeHomeShim } from '../host/guards.mjs';
import { assertNoSymlinkBelow, simpleName } from '../core/paths.mjs';
import { replaceTree } from '../domain/repositories.mjs';
import { detectGojoPlugin, GOJO_PLUGIN_ID } from '../plugins/claude-code.mjs';

/** The workspace whose team skills apply: --workspace, else where the command runs, as the guard sees it, else the default. */
function teamWorkspace() {
  if (invocation.workspaceOverride) return invocation.workspaceOverride;
  return findWorkspace(currentDirectory() || '.')?.ws || workspaceDir();
}

export function run(opts) {
  const sub = opts.positionals[0] || 'list';
  const names = bundledSkillNames();
  if (sub === 'list') {
    say(`skills bundled with gojo ${VERSION} (${names.length})`);
    const home = claudeSkillsDir();
    let ws = null;
    try { const dir = workspaceDir(); if (fs.existsSync(domainFile(dir))) ws = dir; } catch { /* no workspace is fine */ }
    const gojoDir = path.join(workspaceHome(), '.claude', 'skills');
    for (const n of names) {
      const here = [];
      if (ws && fs.existsSync(path.join(ws, '.claude', 'skills', n, 'SKILL.md'))) here.push('workspace (.claude/skills)');
      if (ws && fs.existsSync(path.join(ws, '.gojo', 'skills', n, 'SKILL.md'))) here.push('workspace source (.gojo/skills)');
      if (fs.existsSync(path.join(gojoDir, n, 'SKILL.md'))) here.push(`gojo directory (${gojoDir})`);
      const inHome = fs.existsSync(path.join(home, n, 'SKILL.md'));
      if (inHome) here.push(`Claude home (${home})`);
      const kind = skillKind(n);
      const hint = kind === 'user' ? (inHome ? '' : `; not in ${home} (gojo skills install)`) : (here.length ? '' : '; gojo skills install [--scope user|workspace|directory]');
      note(`${n.padEnd(24)} ${kind.padEnd(9)} installed: ${here.join(', ') || 'nowhere'}${hint}`);
    }
    let team = [];
    try { team = teamSkills(teamWorkspace()); } catch { /* no workspace is fine */ }
    if (team.length) say(`the team's own skills in this workspace (${team.length})`);
    for (const skill of team) note(`${skill.name.padEnd(24)} ${plainLine(skill.description, 100)}`);
    note('read one: gojo skills show <name>');
    note('or as a Claude Code plugin (/gojo:<name>; Claude sees the skills only inside a gojo workspace; use one way, not both): claude plugin marketplace add gouravb20/gojo && claude plugin install gojo@gojo');
    return;
  }
  if (sub === 'show') {
    const asked = opts.positionals[1];
    if (!asked) fail('usage: gojo skills show <name> (gojo skills list)');
    const name = findBundledSkill(asked);
    if (!name) {
      const team = teamSkill(teamWorkspace(), asked);
      if (!team) fail(`unknown bundled skill '${asked}' (gojo skills list)`);
      process.stdout.write(`Base directory for this skill: ${team.dir}\n\n${team.body}\n`);
      return;
    }
    process.stdout.write(`${bundledSkill(name).body}\n`);
    return;
  }
  if (sub === 'install') {
    assertNoClaudeHomeShim(null);
    const scope = opts.scope || '';
    if (scope && !SKILL_SCOPES.includes(scope)) fail(`unknown skills scope '${scope}' (${SKILL_SCOPES.join('|')})`);
    const wanted = opts.positionals.slice(1);
    for (const n of wanted) if (!names.includes(n)) fail(`unknown bundled skill '${n}' (gojo skills list)`);
    // No name and no scope keeps the old meaning: the home-directory skills.
    // A scope with no name installs every skill valid for that scope; the
    // workspace skills may also go into the Claude config home because Claude
    // Code does not load workspace skills in sessions started inside a main
    // clone or a task worktree. They gate themselves on `gojo status --json`,
    // so they stay inert outside a gojo workspace.
    const chosen = wanted.length ? wanted : (scope
      ? names.filter((n) => scope === 'user' || skillKind(n) === 'workspace')
      : names.filter((n) => skillKind(n) === 'user'));
    if (!chosen.length) fail(`no bundled skills to install for scope ${scope || 'user'}`);
    for (const n of chosen) {
      const target = scope || skillKind(n);
      if (target !== 'user' && skillKind(n) === 'user') fail(`${n} runs from the home directory; install it without --scope (Claude config home)`);
    }
    // Detection precedes every target resolution/copy: an installed Claude CLI
    // that cannot answer must not turn an explicit install into duplicates.
    const plugin = (opts.detectPlugin || detectGojoPlugin)({ cwd: process.cwd() });
    if (plugin.error) fail(`could not verify whether ${GOJO_PLUGIN_ID} is enabled: ${plugin.error}; no files were changed`);
    if (plugin.enabled) fail(`${GOJO_PLUGIN_ID} is enabled and supplies the bundled gojo skills; disable/uninstall the plugin before standalone installation (no files were changed)`);
    for (const n of chosen) {
      const target = skillTarget(scope || skillKind(n));
      if (!simpleName(n)) fail(`skill name ${JSON.stringify(n)} must be a simple name`);
      const base = target.base || target.root;
      const dest = assertNoSymlinkBelow(base, path.join(target.root, n), `skill ${n}`);
      if (target.base) fs.mkdirSync(target.root, { recursive: true });
      // A differing install (local edits, another version) is backed up first.
      const changed = replaceTree(base, path.join(bundledSkillsDir(), n), dest, `skill-${n}`);
      note(changed ? `installed skill ${n} -> ${dest}` : `skill ${n} already up to date in ${dest}`);
      // `gojo sync` re-materializes .gojo/skills over .claude/skills: keep that copy current too.
      const source = target.ws && path.join(target.ws, '.gojo', 'skills', n);
      if (source && fs.existsSync(source) && replaceTree(target.ws, path.join(bundledSkillsDir(), n), source, `skill-source-${n}`)) {
        note(`refreshed ${path.relative(target.ws, source)} (commit it to share the update)`);
      }
    }
    return;
  }
  return fail('usage: gojo skills [list] | gojo skills show <name> | gojo skills install [--scope user|workspace|directory] [name...]');
}
