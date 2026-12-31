// The team's own skills, shared in <workspace>/.gojo/skills. Claude Code loads
// them only in a session at the workspace root, so session start lists them at
// every other place too, and `gojo skills show <name>` prints one. Their text
// comes from a shared repository: only real files inside that folder are read,
// and a skill that ships with gojo wins over one with the same name.
import fs from 'node:fs';
import path from 'node:path';
import { plainLine } from './context-layers.mjs';
import { byCodeUnit } from './context-files.mjs';
import { simpleName } from './core/paths.mjs';
import { findBundledSkill } from './host/skills.mjs';

const MAX_BYTES = 1024 * 1024;
const LISTED_CHARS = 2500;

const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

/** <workspace>/.gojo/skills when no part of it below the workspace is a link, else null. */
function skillsDir(ws) {
  const dirs = [path.join(ws, '.gojo'), path.join(ws, '.gojo', 'skills')];
  return dirs.every((dir) => lstat(dir)?.isDirectory()) ? dirs[1] : null;
}

/** `description:` of a frontmatter: plain, quoted, or a folded or literal block. */
function descriptionOf(meta) {
  const lines = meta.split(/\r?\n/);
  const at = lines.findIndex((line) => /^description:/.test(line));
  if (at < 0) return '';
  const first = lines[at].slice('description:'.length).trim();
  const rest = [];
  for (const line of lines.slice(at + 1)) { if (!/^\s+\S/.test(line)) break; rest.push(line.trim()); }
  const text = [/^[>|][+-]?\d?$/.test(first) ? '' : first, ...rest].join(' ').trim();
  return /^(["']).*\1$/s.test(text) ? text.slice(1, -1) : text;
}

/** Whether the frontmatter says `disable-model-invocation: true`, in any letter case, quoted or with a comment behind it. */
const peopleOnly = (meta) => [...meta.matchAll(/^disable-model-invocation[ \t]*:(.*)$/gm)]
  .some(([, value]) => /^(["']?)true\1$/i.test(value.replace(/(^|\s)#.*$/, '').trim()));

/** One team skill as { name, dir, description, body, hidden }, or null when there is no such regular file. */
export function teamSkill(ws, name) {
  if (!simpleName(name) || findBundledSkill(name)) return null;
  const root = skillsDir(ws);
  if (!root) return null;
  const dir = path.join(root, name);
  const file = path.join(dir, 'SKILL.md');
  const stat = lstat(file);
  // The name on disk must be this name, also on a file system that ignores case.
  if (!lstat(dir)?.isDirectory() || !stat?.isFile() || stat.size > MAX_BYTES || !fs.readdirSync(root).includes(name)) return null;
  const text = fs.readFileSync(file, 'utf8').replace(/^\ufeff/, '');
  const [front, meta] = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text) || ['', ''];
  return { name, dir, description: descriptionOf(meta), body: text.slice(front.length).trim(), hidden: peopleOnly(meta) };
}

/** Every team skill of a workspace that `gojo skills show` can print, by name. */
export function teamSkills(ws) {
  const root = skillsDir(ws);
  if (!root) return [];
  return fs.readdirSync(root).sort(byCodeUnit).slice(0, 1000).map((name) => teamSkill(ws, name)).filter(Boolean);
}

/** What session start and subagent start say about them; [] when there are none. A skill only people may start is left out. */
export function teamSkillLines(ws) {
  const skills = teamSkills(ws).filter((skill) => !skill.hidden);
  if (!skills.length) return [];
  const lines = ["The team's own skills for this workspace. When one fits, run its command as a separate call with nothing added (then it needs no approval) and follow what it prints."];
  let chars = 0;
  for (const [i, skill] of skills.entries()) {
    const line = `- gojo skills show ${skill.name}: ${plainLine(skill.description.replace(/\s+/g, ' '), 160).replace(/ {2,}/g, ' ').trim() || '(no description)'}`;
    chars += line.length;
    if (chars > LISTED_CHARS) { lines.push(`- ${skills.length - i} more: gojo skills list`); break; }
    lines.push(line);
  }
  return lines;
}
