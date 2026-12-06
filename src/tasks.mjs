// gojo task model: states, transitions, Markdown task files and the four
// storage tiers. Pure logic plus plain file access; Git and CLI wiring live in
// gojo.mjs. A task is one Markdown file with a small front-matter block.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

export const STATES = ['in-discovery', 'initialized', 'working', 'blocked', 'completed', 'dropped'];
export const OPEN_STATES = ['in-discovery', 'initialized', 'working', 'blocked'];
export const SCOPES = ['user', 'mine', 'workspace', 'repo'];
/** `user-workspace` is the long name of `mine`. */
export const SCOPE_ALIASES = { 'user-workspace': 'mine' };

export const TRANSITIONS = {
  'in-discovery': ['initialized', 'dropped'],
  initialized: ['working', 'blocked', 'dropped'],
  working: ['completed', 'blocked', 'dropped'],
  blocked: ['working', 'dropped'],
  completed: [],
  dropped: [],
};

export function normalizeScope(value) {
  const scope = SCOPE_ALIASES[value] || value;
  if (!SCOPES.includes(scope)) throw new UserError(`unknown task scope '${value}' (${SCOPES.join('|')}, or user-workspace)`);
  return scope;
}

export function assertState(state) {
  if (!STATES.includes(state)) throw new UserError(`unknown task state '${state}' (${STATES.join('|')})`);
  return state;
}

export function assertTransition(from, to) {
  assertState(from);
  assertState(to);
  if (!TRANSITIONS[from].includes(to)) {
    const allowed = TRANSITIONS[from];
    throw new UserError(`cannot move ${/^[aeiou]/i.test(from) ? 'an' : 'a'} ${from} task to ${to}${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ` (${from} is final)`}`);
  }
}

/** A parent completes only when every child is completed or dropped. */
export function openChildren(task, tasks) {
  return tasks.filter((t) => t.parent === task.id && OPEN_STATES.includes(t.state));
}

export function assertCanComplete(task, tasks) {
  const open = openChildren(task, tasks);
  if (open.length) throw new UserError(`${task.id} has ${open.length} open child task(s): ${open.map((t) => `${t.id} (${t.state})`).join(', ')}`);
}

const ID_RE = /^t-[0-9a-z]{6}$/;
export const isTaskId = (value) => ID_RE.test(String(value));

export function newTaskId(existing = new Set(), random = (n) => crypto.randomBytes(n)) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const bytes = random(6);
    let id = 't-';
    for (let i = 0; i < 6; i++) id += (bytes[i] % 36).toString(36);
    if (!existing.has(id)) return id;
  }
  throw new UserError('could not generate a unique task id');
}

const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `group/repo`: exactly two safe path segments. */
export function assertRepoRef(ref) {
  const parts = String(ref).split('/');
  if (parts.length !== 2 || !parts.every((p) => SEGMENT_RE.test(p) && p !== '.' && p !== '..' && !p.includes('..'))) {
    throw new UserError(`'${ref}' is not a repository reference (use group/repo)`);
  }
  return parts.join('/');
}

// ── Markdown task files ─────────────────────────────────────────────────────

const plainScalar = /^[A-Za-z0-9._/@+-][A-Za-z0-9._/@+ -]*$/;
const scalar = (value) => (typeof value === 'string' && plainScalar.test(value) && value.trim() === value ? value : JSON.stringify(String(value)));

export function serializeTask(task) {
  const lines = ['---'];
  lines.push(`id: ${task.id}`);
  lines.push(`title: ${JSON.stringify(String(task.title))}`);
  lines.push(`scope: ${task.scope}`);
  lines.push(`state: ${task.state}`);
  if (task.parent) lines.push(`parent: ${task.parent}`);
  lines.push(`assignee: ${scalar(task.assignee || '')}`);
  lines.push(`repos: ${(task.repos || []).join(', ')}`);
  if (task.branch) lines.push(`branch: ${scalar(task.branch)}`);
  lines.push(`created: ${task.created}`);
  lines.push(`updated: ${task.updated}`);
  lines.push(`source: ${scalar(task.source || 'local')}`);
  if (task.sharedAs) lines.push(`shared-as: ${task.sharedAs}`);
  if (task.reason) lines.push(`reason: ${JSON.stringify(String(task.reason))}`);
  lines.push('history:');
  for (const h of task.history || []) lines.push(`  - ${h.state} ${h.at} ${scalar(h.by || '')}`);
  lines.push('---');
  const body = String(task.body || '').replace(/^\n+/, '');
  return `${lines.join('\n')}\n${body}${body && !body.endsWith('\n') ? '\n' : ''}`;
}

function unscalar(value) {
  const v = value.trim();
  if (v.startsWith('"')) {
    try { return JSON.parse(v); } catch { throw new UserError(`invalid quoted value ${v.slice(0, 30)}`); }
  }
  return v;
}

export function parseTask(text) {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(String(text).replace(/\r\n/g, '\n'));
  if (!match) throw new UserError('missing front matter');
  const task = { history: [], repos: [], body: match[2] };
  let inHistory = false;
  for (const line of match[1].split('\n')) {
    if (inHistory && /^\s+-\s/.test(line)) {
      const [state, at, ...by] = line.replace(/^\s+-\s/, '').split(' ');
      task.history.push({ state, at, by: unscalar(by.join(' ')) });
      continue;
    }
    inHistory = false;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1);
    if (key === 'history') { inHistory = true; continue; }
    if (key === 'repos') task.repos = value.split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === 'shared-as') task.sharedAs = unscalar(value);
    else task[key] = unscalar(value);
  }
  for (const key of ['id', 'title', 'scope', 'state']) if (!task[key]) throw new UserError(`missing ${key}`);
  if (!isTaskId(task.id)) throw new UserError(`invalid id '${task.id}'`);
  assertState(task.state);
  return task;
}

// ── storage tiers ───────────────────────────────────────────────────────────

/**
 * roots: { user: dir, mine: dir|null, workspace: dir|null, repo: dir|null }.
 * A null root means that tier is unavailable here (no workspace).
 */
export function tierRoot(roots, scope) {
  const root = roots[scope];
  if (!root) throw new UserError(`the ${scope} task tier is not available here${scope === 'repo' ? ' (run inside a workspace with a tasks folder)' : scope === 'user' ? '' : ' (run inside a workspace)'}`);
  return root;
}

export function taskFile(roots, task) {
  const root = tierRoot(roots, task.scope);
  if (task.scope === 'repo') {
    if ((task.repos || []).length !== 1) throw new UserError('a repo task names exactly one repository (--repo group/repo)');
    const [group, repo] = assertRepoRef(task.repos[0]).split('/');
    return path.join(root, group, repo, `${task.id}.md`);
  }
  return path.join(root, `${task.id}.md`);
}

/** Refuse to read or write through a symlink anywhere below the tier root. */
export function assertInside(root, file) {
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new UserError(`${file} is outside ${root}`);
  let cur = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st = null;
    try { st = fs.lstatSync(cur); } catch { return; }
    if (st.isSymbolicLink()) throw new UserError(`${cur} is a symbolic link; refusing to follow it`);
  }
}

export function writeTask(roots, task) {
  const file = taskFile(roots, task);
  assertInside(tierRoot(roots, task.scope), file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, serializeTask(task), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

function walkMarkdown(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === '.git' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walkMarkdown(p, out);
    else if (e.isFile() && /^t-[0-9a-z]{6}\.md$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Every task in every available tier, each with its `scope` taken from where the file lives. */
export function loadTasks(roots) {
  const tasks = [];
  const problems = [];
  for (const scope of SCOPES) {
    const root = roots[scope];
    if (!root || !fs.existsSync(root)) continue;
    for (const file of walkMarkdown(root)) {
      try {
        const task = parseTask(fs.readFileSync(file, 'utf8'));
        task.scope = scope;
        task.file = file;
        if (scope === 'repo') {
          const rel = path.relative(root, file).split(path.sep);
          if (rel.length === 3) task.repos = [`${rel[0]}/${rel[1]}`];
        }
        tasks.push(task);
      } catch (e) { problems.push(`${file}: ${e.message}`); }
    }
  }
  return { tasks, problems };
}

/** Resolve a full id or a unique prefix (`t-ab`). */
export function resolveTask(tasks, ref) {
  const wanted = String(ref).toLowerCase();
  const exact = tasks.filter((t) => t.id === wanted);
  if (exact.length === 1) return exact[0];
  const matches = tasks.filter((t) => t.id.startsWith(wanted));
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new UserError(`no task matches '${ref}'`);
  throw new UserError(`'${ref}' is ambiguous: ${matches.map((t) => t.id).join(', ')}`);
}

export function filterTasks(tasks, { assignee = null, scope = null, repo = null, state = null } = {}) {
  return tasks.filter((t) => (!assignee || t.assignee === assignee) && (!scope || t.scope === scope) &&
    (!repo || (t.repos || []).includes(repo)) && (!state || t.state === state));
}

/** Indented tree lines, parents first; tasks whose parent is not shown become roots. */
export function treeLines(tasks, fmt) {
  const ids = new Set(tasks.map((t) => t.id));
  const kids = new Map();
  for (const t of tasks) {
    const key = t.parent && ids.has(t.parent) ? t.parent : '';
    kids.set(key, [...(kids.get(key) || []), t]);
  }
  const lines = [];
  const visit = (t, depth, seen) => {
    lines.push(`${'  '.repeat(depth)}${fmt(t)}`);
    if (seen.has(t.id)) return;
    seen.add(t.id);
    for (const child of (kids.get(t.id) || []).sort((a, b) => a.created.localeCompare(b.created))) visit(child, depth + 1, seen);
  };
  for (const t of (kids.get('') || []).sort((a, b) => a.created.localeCompare(b.created))) visit(t, 0, new Set());
  return lines;
}

export function applyTransition(task, to, { by, at = new Date().toISOString(), reason, tasks = [] } = {}) {
  assertTransition(task.state, to);
  if (to === 'completed') assertCanComplete(task, tasks);
  const next = { ...task, state: to, updated: at, history: [...(task.history || []), { state: to, at, by: by || '' }] };
  if (reason) next.reason = reason; else if (to === 'working') delete next.reason;
  return next;
}
