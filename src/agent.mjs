// Agent guidance: the managed CLAUDE.md/AGENTS.md block, the Claude Code hook
// decisions (`gojo hook`), and the settings entries that register them. Pure
// logic plus plain file reads; workspace state and the CLI live in gojo.mjs.
// Every decision here is fail-open: anything it cannot classify is allowed.
import fs from 'node:fs';
import path from 'node:path';

export const BLOCK_BEGIN = '<!-- gojo:begin (generated; edit domain.json, not this block) -->';
export const BLOCK_END = '<!-- gojo:end -->';
const BEGIN_RE = /^<!-- gojo:begin\b.*-->\s*$/m;
const END_RE = /^<!-- gojo:end -->\s*$/m;

const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '-';

/** The managed section, built only from domain.json (never from machine state). */
export function renderManagedBlock({ repositories = [], docs = 'docs', wiki = 'wiki', artifacts = 'artifacts', root = 'repos' } = {}) {
  const lines = [
    BLOCK_BEGIN,
    '## Workspace rules',
    `- \`${root}/<group>/<repo>\` are read-only reference clones. Never edit, commit or run git writes there.`,
    '- Work only in task worktrees: `gojo worktree create <group> <repo> <task>` (one per repository; use the same task name across repositories for a cross-repo change).',
    '- Know where you are: `gojo worktree whoami --json`. Orient yourself with `gojo status --json`.',
    '- Never edit `domain.lock.json` by hand; run `gojo sync --update-lock` only when the user asks.',
    '- Never read `~/.gojo.json`, print credentials, or run `gojo env --export`.',
    "- Don't start or stop the MCP gateway (`gojo mcp up|down|restart`) unless asked.",
    `- Outputs: HTML -> \`${artifacts}/\`, Markdown for people -> \`${wiki}/\`, agent context -> \`${docs}/\`. Diagrams are Mermaid.`,
    '- Skills: start with `gojo-workspace`; see `gojo skills list` for the rest.',
    '',
    '## Repositories',
    '| Path | Branch | Purpose |',
    '|---|---|---|',
  ];
  if (!repositories.length) lines.push('| _(none declared; `gojo repo add <url>`)_ | | |');
  for (const r of [...repositories].sort((a, b) => a.path.localeCompare(b.path))) {
    lines.push(`| ${cell(r.path)} | ${cell(r.ref)} | ${cell(r.description)} |`);
  }
  lines.push(BLOCK_END);
  return lines.join('\n');
}

/** Replace the managed block in `text`, or append it. Refuses a half-open block. */
export function applyManagedBlock(text, block) {
  const source = String(text ?? '');
  const begin = BEGIN_RE.exec(source);
  const end = END_RE.exec(source);
  if (!begin !== !end || (begin && end && end.index < begin.index)) {
    throw new Error('the gojo managed block is damaged (one marker missing or out of order); fix or remove the gojo:begin/gojo:end lines');
  }
  let next;
  if (begin && end) next = `${source.slice(0, begin.index)}${block}${source.slice(end.index + end[0].trimEnd().length)}`;
  else next = source.trim() ? `${source.replace(/\s+$/, '')}\n\n${block}\n` : `${block}\n`;
  return { text: next, changed: next !== source };
}

// ── hook registration ───────────────────────────────────────────────────────

export const HOOK_PREFIX = 'gojo hook ';
export const HOOK_EVENTS = {
  SessionStart: { matcher: 'startup|resume|clear|compact', command: `${HOOK_PREFIX}session-start`, timeout: 20 },
  PreToolUse: { matcher: 'Edit|Write|MultiEdit|NotebookEdit|Read|Bash', command: `${HOOK_PREFIX}pre-tool-use`, timeout: 10 },
  Stop: { matcher: null, command: `${HOOK_PREFIX}stop`, timeout: 10 },
};

export const isGojoHookEntry = (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => typeof h?.command === 'string' && h.command.startsWith(HOOK_PREFIX));

function withoutGojo(settings) {
  const next = { ...settings };
  if (!next.hooks || typeof next.hooks !== 'object') return next;
  const hooks = {};
  for (const [event, entries] of Object.entries(next.hooks)) {
    const kept = Array.isArray(entries) ? entries.filter((e) => !isGojoHookEntry(e)) : entries;
    if (!Array.isArray(kept) || kept.length) hooks[event] = kept;
  }
  if (Object.keys(hooks).length) next.hooks = hooks; else delete next.hooks;
  return next;
}

/** Settings with gojo's hook entries present exactly once; other entries are untouched. */
export function mergeHookSettings(settings) {
  const base = withoutGojo(settings && typeof settings === 'object' ? settings : {});
  const hooks = { ...(base.hooks || {}) };
  for (const [event, def] of Object.entries(HOOK_EVENTS)) {
    const entry = { hooks: [{ type: 'command', command: def.command, timeout: def.timeout }] };
    if (def.matcher) entry.matcher = def.matcher;
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), entry];
  }
  return { ...base, hooks };
}

export function removeHookSettings(settings) { return withoutGojo(settings && typeof settings === 'object' ? settings : {}); }

export function hooksInstalled(settings) {
  return Object.keys(HOOK_EVENTS).every((event) => (settings?.hooks?.[event] || []).some((e) => isGojoHookEntry(e) && e.hooks.some((h) => h.command === HOOK_EVENTS[event].command)));
}

// ── workspace and path classification ───────────────────────────────────────

// Real path of the deepest existing ancestor plus the not-yet-created rest, so a file
// about to be written compares correctly against already-resolved roots (/var -> /private/var).
const real = (p) => {
  let rest = '';
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), rest); } catch { /* go up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    rest = path.join(path.basename(cur), rest);
    cur = parent;
  }
};
const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The nearest directory at or above `start` that holds a domain.json, with its repositories root. */
export function findWorkspace(start) {
  let dir = path.resolve(start || '.');
  for (;;) {
    const file = path.join(dir, 'domain.json');
    if (fs.existsSync(file)) {
      try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        const root = String(raw?.repositories?.root || 'repos').replace(/^\/+|\/+$/g, '');
        return { ws: dir, root, raw };
      } catch { return null; }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** `{ group, repo }` when `target` is inside a main clone `<ws>/<root>/<group>/<repo>`, else null. */
export function mainCloneOf(info, target) {
  if (!info) return null;
  const rootDir = real(path.join(info.ws, info.root));
  const abs = real(path.resolve(target));
  if (!within(abs, rootDir) || abs === rootDir) return null;
  const parts = path.relative(rootDir, abs).split(path.sep);
  if (parts.length < 2) return null;
  return { group: parts[0], repo: parts[1], dir: path.join(rootDir, parts[0], parts[1]) };
}

const deny = (reason) => ({ deny: true, reason });
const createHint = (c) => `Create a task worktree first: gojo worktree create ${c.group} ${c.repo} <task>`;

/** PreToolUse for file tools. `secrets` is the credentials file path. */
export function decideFileTool({ tool, input, cwd, secrets }) {
  const target = input?.file_path || input?.notebook_path;
  if (!target) return null;
  const abs = path.resolve(cwd || '.', String(target));
  const info = findWorkspace(cwd) || findWorkspace(path.dirname(abs));
  if (!info) return null;
  if (secrets && real(abs) === real(secrets)) return deny('gojo credentials file: do not read or edit it. Credentials are entered by the user through gojo add-mcp / gojo mcp import.');
  if (tool === 'Read') return null;
  const clone = mainCloneOf(info, abs);
  if (clone) return deny(`${clone.group}/${clone.repo} is a read-only main clone. ${createHint(clone)}`);
  return null;
}

const SEPARATORS = /&&|\|\||;|\||\n/;
const unquote = (s) => s.replace(/^['"]|['"]$/g, '');

/**
 * PreToolUse for Bash: block git writes in a main clone (through `guardDenial`,
 * the same allowlist as `gojo worktree guard`) and any route to the credentials.
 */
export function decideBash({ command, cwd, secrets, guardDenial }) {
  const text = String(command || '');
  if (!text.trim()) return null;
  const info = findWorkspace(cwd);
  if (!info) return null;
  if (/\.gojo\.json\b/.test(text) || (secrets && text.includes(secrets))) {
    return deny('gojo credentials file: do not read it. Credentials are entered by the user through gojo add-mcp / gojo mcp import.');
  }
  if (/\bgojo\s+env\b[^;&|\n]*--export\b/.test(text)) return deny('gojo env --export prints credential values; do not run it.');
  let dir = path.resolve(cwd || '.');
  for (const segment of text.split(SEPARATORS)) {
    let tokens = segment.trim().split(/\s+/).filter(Boolean).map(unquote);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (!tokens.length) continue;
    if (tokens[0] === 'cd' && tokens[1]) { dir = path.resolve(dir, tokens[1].replace(/^~(?=\/|$)/, process.env.HOME || '~')); continue; }
    if (path.basename(tokens[0]) !== 'git') continue;
    tokens = tokens.slice(1);
    let where = dir;
    while (tokens[0] === '-C' && tokens[1]) { where = path.resolve(where, tokens[1]); tokens = tokens.slice(2); }
    const clone = mainCloneOf(info, where);
    if (!clone || !tokens.length) continue;
    const denied = guardDenial(tokens);
    if (denied) return deny(`${clone.group}/${clone.repo} is a read-only main clone: git ${tokens.join(' ')} is not allowed (${denied}). ${createHint(clone)}`);
  }
  return null;
}

export const preToolUseDecision = (decision) => (decision
  ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } }
  : null);
