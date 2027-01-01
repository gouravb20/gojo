// Agent guidance: the managed CLAUDE.md/AGENTS.md block, the Claude Code hook
// decisions (`gojo hook`), and the settings entries that register them. Pure
// logic plus plain file reads; workspace state and the CLI live in gojo.mjs.
// Every decision here is fail-open: anything it cannot classify is allowed.
// (An exception is different: `gojo hook` denies guarded tools when one is thrown.)
// The Bash write check is a heuristic for obvious commands, not a shell sandbox.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { artifactsDenial, artifactsGitDenial, checkoutOfGitDir, docsWorktreeOf, gitMoveDenial, scratchPushDenial, writeDenial } from './guard-places.mjs';
import { real, within } from './real-path.mjs';
import { ownerAt } from './workspace-owner.mjs';
import { DESTRUCTIVE_DEFAULT, DESTRUCTIVE_MODES, destructiveReason } from './destructive.mjs';
import { publishQuestion } from './publish-guard.mjs';

export const BLOCK_BEGIN = '<!-- gojo:begin (generated; edit domain.json, not this block) -->';
export const BLOCK_END = '<!-- gojo:end -->';
const BEGIN_RE = /^<!-- gojo:begin\b.*-->\s*$/m;
const END_RE = /^<!-- gojo:end -->\s*$/m;

const cell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim() || '-';

/**
 * What goes where. A workspace still on `docs` keeps the line it had before
 * 0.42.0: members on different versions would otherwise rewrite CLAUDE.md in turns.
 */
function folderRules({ docs, wiki, artifacts, root }) {
  if (docs === 'docs') return [`- Outputs: HTML -> \`${artifacts}/\`, Markdown for people -> \`${wiki}/\`, agent context -> \`${docs}/\`. Diagrams are Mermaid.`];
  return [
    `- Four folders: \`${root}/\` is code; \`${docs}/\` is reviewed documentation (Markdown, Mermaid, SVG and PNG, never code); \`${wiki}/\` is Markdown for people; \`${artifacts}/\` is HTML and other output. Diagrams are Mermaid.`,
    `- Docs about one repository are in \`${docs}/repos/<group>/<repo>/\`; write them with \`gojo docs <group/repo>\`. \`${docs}/repos.md\` is generated from \`domain.json\` (\`gojo context update\`). \`gojo context\` shows what applies where you are.`,
  ];
}

/** The managed section, built only from domain.json (never from machine state). */
export function renderManagedBlock({ repositories = [], docs = 'docs', wiki = 'wiki', artifacts = 'artifacts', root = 'repos' } = {}) {
  const lines = [
    BLOCK_BEGIN,
    '## Workspace rules',
    `- \`${root}/<group>/<repo>\` are read-only reference clones. Never edit, commit or run git writes there.`,
    '- Work only in task worktrees: `gojo worktree create <group> <repo> <task>` (one per repository; use the same task name across repositories for a cross-repo change).',
    '- Start work with `gojo start <work-item> --repos a,b`; sibling task worktrees are yours to edit, `repos/` never is; preview shipping with `gojo finish <id>` (dry run), then, after the user confirms, `gojo finish <id> --apply` pushes and opens one linked PR per repository in merge order; after the merge `gojo finish <id> --cleanup` removes the finished worktrees (see the gojo-task-finish skill).',
    '- Know where you are: `gojo worktree whoami --json`. Orient yourself with `gojo status --json`.',
    '- Never edit `domain.lock.json` by hand; run `gojo sync --update-lock` only when the user asks.',
    '- Never read `~/.gojo.json`, print credentials, or run `gojo env --export`.',
    "- Don't start or stop the MCP gateway (`gojo mcp up|down|restart`) unless asked.",
    ...folderRules({ docs, wiki, artifacts, root }),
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

// The legacy (0.11.0) spelling, resolved on PATH by Claude Code. Still written
// when `gojo` on PATH is the running gojo.mjs itself (a same-file symlink such
// as an npm bin link); otherwise the command is an absolute node + script pair.
export const HOOK_PREFIX = 'gojo hook ';
export const HOOK_EVENT_NAMES = { SessionStart: 'session-start', PreToolUse: 'pre-tool-use', Stop: 'stop' };
const HOOK_SHAPE = {
  SessionStart: { matcher: 'startup|resume|clear|compact', timeout: 20 },
  PreToolUse: { matcher: 'Edit|Write|MultiEdit|NotebookEdit|Read|Bash|Monitor', timeout: 10 },
  Stop: { matcher: null, timeout: 10 },
};

/** The three hook definitions for one invocation prefix (e.g. `gojo hook ` or `'<node>' '<gojo.mjs>' hook `). */
export function hookEvents(prefix = HOOK_PREFIX) {
  return Object.fromEntries(Object.entries(HOOK_SHAPE).map(([event, shape]) => [event, { ...shape, command: `${prefix}${HOOK_EVENT_NAMES[event]}` }]));
}
/** Legacy definitions, kept for API compatibility. */
export const HOOK_EVENTS = hookEvents(HOOK_PREFIX);

/** Quote one word for the shell Claude Code runs hook commands in. */
export function shellQuote(word, platform = process.platform) {
  const s = String(word);
  if (platform === 'win32') {
    if (s.includes('"')) throw new Error(`cannot quote ${s} for a Windows hook command`);
    return `"${s}"`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

const isExecutableFile = (file) => {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
};
const realOrNull = (file) => { try { return fs.realpathSync.native(file); } catch { return null; } };

/** The first executable `name` on `pathValue`, without running anything (a `command -v` equivalent). */
export function whichOnPath(name, pathValue = process.env.PATH || '', platform = process.platform) {
  const exts = platform === 'win32' ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => e.toLowerCase())] : [''];
  for (const dir of String(pathValue).split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue; // a relative PATH entry depends on the session's cwd
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * The hook command prefix for this installation. `gojo hook ` only when `gojo`
 * on `pathValue` is the running script itself (same real file); otherwise an
 * absolute `<node> <gojo.mjs> hook ` pair, so the hooks run (and protect) even
 * when gojo is not on PATH or a different, older gojo is. Throws with the reason
 * when neither can be produced. `node` prefers a same-file `node` on PATH (a
 * stable symlink such as /opt/homebrew/bin/node) over the versioned real path.
 */
export function hookCommandPrefix({ nodePath, scriptPath, pathValue = process.env.PATH || '', platform = process.platform } = {}) {
  if (!scriptPath || !path.isAbsolute(scriptPath) || !isRegularFile(scriptPath)) {
    throw new Error(`cannot build the hook command: gojo.mjs ${scriptPath ? `at ${scriptPath} is missing or not absolute` : 'path is unknown'}`);
  }
  const script = realOrNull(scriptPath) || scriptPath;
  const onPath = whichOnPath('gojo', pathValue, platform);
  if (onPath && realOrNull(onPath) === script) return HOOK_PREFIX;
  if (!nodePath || !path.isAbsolute(nodePath) || !isExecutableFile(nodePath)) {
    throw new Error(`cannot build the hook command: node ${nodePath ? `at ${nodePath} is not an absolute executable` : 'path is unknown'}`);
  }
  const realNode = realOrNull(nodePath) || nodePath;
  const pathNode = whichOnPath('node', pathValue, platform);
  const node = pathNode && realOrNull(pathNode) === realNode ? pathNode : nodePath;
  return `${shellQuote(node, platform)} ${shellQuote(script, platform)} hook `;
}
function isRegularFile(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }

// Split a generated command into words: plain words, '...' (with '\'' escapes)
// and "..." without escapes. Anything else is not a form gojo writes.
function generatedWords(command) {
  const words = [];
  const re = /\s*(?:'((?:[^']|'\\'')*)'|"([^"]*)"|([^\s'"\\]+))(?=\s|$)/y;
  let m;
  let at = 0;
  const text = String(command).trim();
  while (at < text.length && (m = re.exec(text))) {
    words.push(m[1] !== undefined ? m[1].replace(/'\\''/g, "'") : m[2] !== undefined ? m[2] : m[3]);
    at = re.lastIndex;
  }
  return at >= text.length ? words : null;
}

/**
 * Recognize only the hook commands gojo generates: `gojo hook <event>` (legacy)
 * and `<node> <.../gojo.mjs> hook <event>` (absolute, quoted or not). Returns
 * { form:'legacy'|'absolute', event, node?, script? } or null.
 */
export function parseGojoHookCommand(command) {
  if (typeof command !== 'string') return null;
  const words = generatedWords(command);
  if (!words) return null;
  const events = Object.values(HOOK_EVENT_NAMES);
  if (words.length === 3 && words[0] === 'gojo' && words[1] === 'hook' && events.includes(words[2])) return { form: 'legacy', event: words[2] };
  if (words.length === 4 && words[2] === 'hook' && events.includes(words[3]) && words[1].split(/[\\/]/).pop() === 'gojo.mjs'
    && /(^|[\\/])node(\.exe)?$/i.test(words[0])) {
    return { form: 'absolute', event: words[3], node: words[0], script: words[1] };
  }
  return null;
}

export const isGojoHookEntry = (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => parseGojoHookCommand(h?.command));

/** Every gojo hook command in the settings, per event: [{ event, command, parsed }]. */
export function gojoHookCommands(settings) {
  const found = [];
  for (const [event, entries] of Object.entries(settings?.hooks || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      for (const h of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        const parsed = parseGojoHookCommand(h?.command);
        if (parsed) found.push({ event, command: h.command, parsed });
      }
    }
  }
  return found;
}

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

/**
 * Settings with gojo's hook entries present exactly once, in the given
 * invocation form. Legacy and older absolute gojo entries are replaced; other
 * entries and settings are untouched.
 */
export function mergeHookSettings(settings, { commandPrefix = HOOK_PREFIX } = {}) {
  const base = withoutGojo(settings && typeof settings === 'object' ? settings : {});
  const hooks = { ...(base.hooks || {}) };
  for (const [event, def] of Object.entries(hookEvents(commandPrefix))) {
    const entry = { hooks: [{ type: 'command', command: def.command, timeout: def.timeout }] };
    if (def.matcher) entry.matcher = def.matcher;
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), entry];
  }
  return { ...base, hooks };
}

export function removeHookSettings(settings) { return withoutGojo(settings && typeof settings === 'object' ? settings : {}); }

/**
 * With `commandPrefix`: every event carries exactly that invocation. Without:
 * every event carries some gojo hook command (any generated form).
 */
export function hooksInstalled(settings, { commandPrefix } = {}) {
  const defs = hookEvents(commandPrefix || HOOK_PREFIX);
  return Object.keys(defs).every((event) => (settings?.hooks?.[event] || []).some((e) => Array.isArray(e?.hooks)
    && e.hooks.some((h) => (commandPrefix ? h?.command === defs[event].command : parseGojoHookCommand(h?.command)?.event === HOOK_EVENT_NAMES[event]))));
}

// ── workspace and path classification ───────────────────────────────────────

/**
 * The workspace `start` belongs to, with its repositories root: the nearest
 * directory at or above it that holds a domain.json. Two places belong to
 * another workspace: a docs session's worktree of the workspace repository, and
 * a folder of an organization's artifacts clone.
 */
export function findWorkspace(start) {
  let dir = path.resolve(start || '.');
  for (;;) {
    const owner = ownerAt(dir, start || '.');
    if (owner === null) return null;
    if (owner) dir = owner;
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
/** One question for the user with every reason that applies, or null when none does. */
function askUser(...reasons) {
  const found = reasons.filter(Boolean);
  return found.length ? { ask: true, reason: `${found.join(' ')} Confirm only if this is what you want.` } : null;
}
// `gojo mcp token` hands the gateway Bearer token to Claude Code's headersHelper.
// That helper runs out of band (not through a Bash tool call); an agent has no use for it.
const TOKEN_HELPER = /\bgojo(?:\.mjs)?['"]?\s+(?:[^\s;&|]+\s+)*?mcp\s+token\b/;
// Recording trust accepts everything a shared workspace runs on this machine
// (declared test commands, tools, plugins, MCP routes): that is the user's
// decision after reading `gojo trust --show`, never an agent's. `--show` and
// `--revoke` stay allowed.
const TRUST_RECORD = /\bgojo(?:\.mjs)?['"]?\s+(?:[^\s;&|]+\s+)*?trust(?=\s|$|[;&|)])(?![^;&|\n]*\s--(?:show|revoke|mode(?:=|\s+)strict)(?=\s|$|[;&|=]))/;
// --mode source records trust, so anything but strict is the user's to run; so is GOJO_TRUST (consent in the environment).
const TRUST_MODE = /\bgojo(?:\.mjs)?['"]?\s+(?:[^\s;&|]+\s+)*?trust(?=\s)[^;&|\n]*\s--mode(?:=|\s+)(?!strict(?=\s|$|[;&|)]))/;
const TRUST_ENV = /\bGOJO_TRUST=|\bexport\s+GOJO_TRUST\b/;
// Scheduling a job that keeps running after the session ends is the user's decision.
const AUTOUPDATE_ON = /\bgojo(?:\.mjs)?['"]?\s+autoupdate\s+on(?=\s|$|[;&|)])/;
const TRUST_FLAG = /\bgojo(?:\.mjs)?['"]?\s[^;&|\n]*\s--trust(?=\s|$|[;&|=])/;
const TRUST_DENIAL = 'gojo trust (or --trust) records that the user accepts everything this workspace runs on this machine, including declared test commands; only the user may do that. Show them gojo trust --show and ask them to run gojo trust themselves.';
// The gateway Bearer token file. Read from the hook's own environment only: a guard must never fail.
const gatewayTokenPath = () => path.resolve(process.env.GOJO_MCP_TOKEN_FILE
  || path.join(process.env.GOJO_STATE_DIR || path.join(os.homedir(), '.local', 'share', 'gojo'), 'gateway', 'token'));
const TOKEN_FILE_DENIAL = 'the MCP gateway token file: do not read or edit it. MCP routes are already configured for your client.';
const createHint = (c) => `Create a task worktree first: gojo worktree create ${c.group} ${c.repo} <task>`;

/** PreToolUse for file tools. `secrets` is the credentials file path. */
export function decideFileTool({ tool, input, cwd, secrets }) {
  const target = input?.file_path || input?.notebook_path;
  if (!target) return null;
  const abs = path.resolve(cwd || '.', String(target));
  if (real(abs) === real(gatewayTokenPath())) return deny(TOKEN_FILE_DENIAL);
  const session = findWorkspace(cwd);
  const info = session || findWorkspace(path.dirname(abs));
  if (tool !== 'Read') {
    const shared = artifactsDenial(session?.ws || null, cwd || '.', real(abs));
    if (shared) return deny(shared);
  }
  if (!info) return null;
  if (secrets && real(abs) === real(secrets)) return deny('gojo credentials file: do not read or edit it. Credentials are entered by the user through gojo add-mcp / gojo mcp import.');
  if (tool === 'Read') return null;
  const reason = writeDenial(info, mainCloneOf(info, abs), { target: real(abs), bytes: sizeAfter(tool, input, abs) });
  return reason ? deny(reason) : null;
}

/** The size of the file after a file tool ran, or null when the input does not say. */
function sizeAfter(tool, input, file) {
  const size = (text) => Buffer.byteLength(String(text ?? ''));
  if (tool === 'Write') return size(input.content);
  const edits = tool === 'Edit' ? [input] : tool === 'MultiEdit' && Array.isArray(input.edits) ? input.edits : null;
  if (!edits) return null;
  let before = '';
  try { before = fs.readFileSync(file, 'utf8'); } catch { /* a new file */ }
  return edits.reduce((sum, e) => {
    const times = e?.replace_all && e.old_string ? before.split(String(e.old_string)).length - 1 : 1;
    return sum + times * (size(e?.new_string) - size(e?.old_string));
  }, size(before));
}

const SEPARATORS = /&&|\|\||;|\||\n/;
const unquote = (s) => s.replace(/^['"]|['"]$/g, '');
// The 0.11.0 tokenizer, kept as the fallback for the git check when the lexer
// below cannot classify a command (so that check never gets weaker).
const naiveSegments = (text) => text.split(SEPARATORS).map((segment) => segment.trim().split(/\s+/).filter(Boolean).map(unquote));

/**
 * A small POSIX-shell lexer for the obvious cases: words (with '...', "..." and
 * backslash quoting), command separators (; & && || | |& newline, parentheses),
 * redirections and here-documents. A $(...) or `...` substitution stays inside
 * its word (whose `$` then marks it as not a literal path); the commands inside
 * it are not inspected. Returns [{ words, redirects:[{ op, target }] }] or null
 * for an unterminated quote or substitution - the caller then stays fail-open.
 */
export function lexShell(text) {
  const s = String(text ?? '');
  const segments = [];
  const heredocs = []; // [{ delimiter, strip }] waiting for the next newline
  let words = [];
  let redirects = [];
  let word = null;
  let pending = null; // a redirection operator waiting for its target word
  const pushWord = () => {
    if (word === null) return;
    if (pending === '<<' || pending === '<<-') heredocs.push({ delimiter: word, strip: pending === '<<-' });
    else if (pending) redirects.push({ op: pending, target: word });
    else words.push(word);
    pending = null;
    word = null;
  };
  const endSegment = () => {
    pushWord();
    if (pending) return false;
    if (words.length || redirects.length) segments.push({ words, redirects });
    words = [];
    redirects = [];
    return true;
  };
  // Index of the character closing a substitution that starts at i ($( or `).
  const substitutionEnd = (i) => {
    if (s[i] === '`') {
      for (let j = i + 1; j < s.length; j++) { if (s[j] === '\\') j++; else if (s[j] === '`') return j; }
      return -1;
    }
    let depth = 0;
    let quote = null;
    for (let j = i + 1; j < s.length; j++) {
      const ch = s[j];
      if (quote) { if (ch === quote) quote = null; else if (ch === '\\' && quote === '"') j++; continue; }
      if (ch === '\\') j++;
      else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return j;
    }
    return -1;
  };
  const isSubstitution = (i) => s[i] === '`' || (s[i] === '$' && s[i + 1] === '(');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      word = (word ?? '') + s.slice(i + 1, j);
      i = j;
    } else if (c === '"') {
      let buf = '';
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (isSubstitution(j)) {
          const close = substitutionEnd(j);
          if (close < 0) return null;
          buf += s.slice(j, close + 1);
          j = close;
        } else if (s[j] === '\\' && j + 1 < s.length && '"\\$`\n'.includes(s[j + 1])) buf += s[++j];
        else buf += s[j];
      }
      if (j >= s.length) return null;
      word = (word ?? '') + buf;
      i = j;
    } else if (c === '\\') {
      if (i + 1 < s.length) { if (s[i + 1] !== '\n') word = (word ?? '') + s[i + 1]; i++; }
    } else if (isSubstitution(i)) {
      const close = substitutionEnd(i);
      if (close < 0) return null;
      word = (word ?? '') + s.slice(i, close + 1);
      i = close;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      pushWord();
    } else if (c === '#' && word === null) {
      while (i + 1 < s.length && s[i + 1] !== '\n') i++;
    } else if (c === '\n') {
      if (!endSegment()) return null;
      while (heredocs.length) { // skip each here-document body, up to its delimiter line
        const { delimiter, strip } = heredocs.shift();
        let at = i + 1;
        for (;;) {
          if (at >= s.length) { i = s.length; break; }
          const eol = s.indexOf('\n', at);
          const line = s.slice(at, eol < 0 ? s.length : eol);
          i = eol < 0 ? s.length : eol;
          if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) break;
          at = i + 1;
        }
      }
    } else if (c === ';' || c === '(' || c === ')' || (c === '{' && word === null && /\s/.test(s[i + 1] || ' '))) {
      if (!endSegment()) return null;
    } else if (c === '&' || c === '|') {
      if (c === '&' && s[i + 1] === '>') { // &> and &>> write both streams
        pushWord();
        if (pending) return null;
        i++;
        if (s[i + 1] === '>') { i++; pending = '&>>'; } else pending = '&>';
        continue;
      }
      if (s[i + 1] === c || (c === '|' && s[i + 1] === '&')) i++;
      if (!endSegment()) return null;
    } else if (c === '>' || c === '<') {
      let fd = '';
      if (word !== null && /^\d+$/.test(word) && /\d/.test(s[i - 1] || '')) { fd = word; word = null; } else pushWord();
      if (pending) return null;
      let op = c;
      if (c === '<' && s[i + 1] === '<' && s[i + 2] === '<') { op = '<<<'; i += 2; }
      else if (c === '<' && s[i + 1] === '<' && s[i + 2] === '-') { op = '<<-'; i += 2; }
      else if (s[i + 1] === c) { op += c; i++; }
      else if (c === '>' && s[i + 1] === '|') i++;
      else if (c === '<' && s[i + 1] === '>') { op = '<>'; i++; }
      if (op.length === 1 || op === '>>') { if (s[i + 1] === '&') { op += '&'; i++; } }
      pending = op.startsWith('<<') ? op : `${fd}${op}`;
    } else {
      word = (word ?? '') + c;
    }
  }
  if (!endSegment()) return null;
  return segments;
}

const OUTPUT_REDIRECT = /^\d*(>|>>|<>)$|^&>>?$/;
// Options of git itself, before the subcommand, whose value is the next word.
const GIT_VALUE_OPTIONS = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
const WRAPPERS = new Set(['sudo', 'command', 'builtin', 'nohup', 'time', 'exec', 'env', 'doas']);
const expandHome = (p) => p.replace(/^~(?=\/|$)/, process.env.HOME || '~');

// Operands (non-option words) of a simple command, honouring `--`. Options in
// `withValue` consume the next word; their values are returned separately.
function operands(args, withValue = []) {
  const plain = [];
  const values = {};
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (options && a === '--') { options = false; continue; }
    if (options && a.length > 1 && a.startsWith('-')) {
      const flag = withValue.find((f) => a === f);
      if (flag && i + 1 < args.length) (values[flag] ||= []).push(args[++i]);
      else { const long = withValue.find((f) => f.startsWith('--') && a.startsWith(`${f}=`)); if (long) (values[long] ||= []).push(a.slice(long.length + 1)); }
      continue;
    }
    plain.push(a);
  }
  return { plain, values };
}

/**
 * The paths a simple command obviously writes: [{ target, removes, kind, sources }],
 * where `removes` marks rm/mv operands (removing a directory that holds main clones
 * is a write into them) and kind is 'write', 'mkdir' or 'remove'. `sources` are the
 * operands cp and mv put at the target; `moves` tells mv from cp. Empty when the
 * command is not one it knows.
 */
export function writeTargets(words, redirects) {
  const found = [];
  const add = (names, more = {}) => found.push(...names.map((target) => ({ target, removes: false, kind: 'write', ...more })));
  add(redirects.filter((r) => OUTPUT_REDIRECT.test(r.op)).map((r) => r.target));
  let args = [...words];
  while (args.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(args[0]) || WRAPPERS.has(args[0]))) {
    const head = args.shift();
    if (head === 'env' || head === 'sudo' || head === 'doas') while (args.length && args[0].startsWith('-')) args.shift();
  }
  const result = () => found.filter(({ target }) => target && target !== '-' && !/^\d+$/.test(target) && !target.includes('$'));
  if (!args.length) return result();
  const name = path.basename(args[0]);
  const rest = args.slice(1);
  if (name === 'tee') add(operands(rest).plain);
  else if (name === 'rm') add(operands(rest).plain, { removes: true, kind: 'remove' });
  else if (name === 'mv' || name === 'cp') {
    const { plain, values } = operands(rest, ['-t', '--target-directory', '-S', '--suffix']);
    const dirs = [...(values['-t'] || []), ...(values['--target-directory'] || [])];
    const moves = name === 'mv';
    const sources = dirs.length || plain.length < 2 ? plain : plain.slice(0, -1);
    if (moves) add(sources, { removes: true, kind: 'remove' });
    if (dirs.length) add(dirs, { sources, moves }); else if (plain.length > 1) add([plain[plain.length - 1]], { removes: moves, sources, moves });
  } else if (name === 'touch' || name === 'mkdir') {
    add(operands(rest, ['-m', '--mode', '-r', '-d', '-t']).plain, name === 'mkdir' ? { kind: 'mkdir' } : {});
  } else if (name === 'sed' || name === 'gsed') {
    const inPlace = rest.some((a) => /^--in-place(=|$)/.test(a) || /^-[A-Za-z]*i/.test(a));
    if (inPlace) {
      const { plain, values } = operands(rest, ['-e', '--expression', '-f', '--file', '-l', '--line-length']);
      const files = plain.filter((a) => a !== '');
      const scripted = values['-e'] || values['--expression'] || values['-f'] || values['--file'];
      add(scripted ? files : files.slice(1));
    }
  } else if (name === 'perl') {
    const inPlace = rest.some((a) => /^-[A-Za-z]*i/.test(a));
    if (inPlace) {
      const { plain, values } = operands(rest, ['-e', '-E', '-M', '-m', '-I']);
      const files = plain.filter((a) => a !== '');
      add(values['-e'] || values['-E'] ? files : files.slice(1));
    }
  }
  return result();
}

/**
 * The files one write target of a shell command stands for, as writeDenial takes
 * them: [{ target, kind, bytes, from, moved }]. `cp a.md docs/` writes docs/a.md.
 */
function writtenPlaces(dir, { target, kind, sources, moves = false }) {
  const abs = path.resolve(dir, expandHome(target));
  if (!sources) return [{ target: real(abs), kind }];
  const stat = (file) => { try { return fs.statSync(file); } catch { return null; } };
  const into = target.endsWith('/') || sources.length > 1 || Boolean(stat(abs)?.isDirectory());
  const places = sources.filter((source) => !source.includes('$')).map((source) => {
    const from = path.resolve(dir, expandHome(source));
    const found = stat(from);
    // Of a glob only a plain extension says what is written (*.js, not src/*).
    if (/[*?[]/.test(path.basename(source)) && !/\.\w+$/.test(source)) return { target: real(abs), kind: 'mkdir' };
    const to = real(into ? path.join(abs, path.basename(from)) : abs);
    const moved = moves ? from : null;
    return found?.isDirectory() ? { target: to, kind: 'tree', from, moved } : { target: to, kind: 'write', bytes: found?.size ?? null, moved };
  });
  return places.length ? places : [{ target: real(abs), kind: into ? 'mkdir' : kind }];
}

/**
 * Every place a Git command works in, as [{ at, denied }] with `denied` the reason
 * why the allowlist refuses it there (null when it does not). `tokens` are the words
 * after `git`, `dir` the shell's directory. A leading -C is judged with every option
 * that follows; the places other global options name are judged by the subcommand.
 */
function gitPlaces(tokens, dir, guardDenial) {
  let where = dir;
  let i = 0;
  const cd = () => { where = path.resolve(where, expandHome(tokens[i + 1])); i += 2; };
  while (tokens[i] === '-C' && tokens[i + 1]) cd();
  const places = [{ at: where, denied: tokens.length > i ? guardDenial(tokens.slice(i)) : null }];
  const named = { '--git-dir': null, '--work-tree': null };
  while (tokens[i]?.startsWith('-')) {
    if (tokens[i] === '-C' && tokens[i + 1]) { cd(); continue; }
    const [, option, value] = /^(--git-dir|--work-tree)(?:=(.*))?$/s.exec(tokens[i]) || [];
    if (option) named[option] = value ?? tokens[i + 1] ?? null;
    i += GIT_VALUE_OPTIONS.has(tokens[i]) ? 2 : 1;
  }
  const command = tokens.slice(i);
  if (!command.length) return { places, command };
  const denied = guardDenial(command);
  places.push({ at: where, denied });
  // Git reads both relative to the last -C.
  if (named['--git-dir']) places.push({ at: checkoutOfGitDir(path.resolve(where, expandHome(named['--git-dir']))), denied });
  if (named['--work-tree']) places.push({ at: path.resolve(where, expandHome(named['--work-tree'])), denied });
  return { places, command };
}

/** Why a Git command may not run at one of its places, or null. */
function gitDenial(info, { at, denied }, command, shown) {
  if (info && command[0] === 'push') { const scratch = scratchPushDenial(info, at); if (scratch) return scratch; }
  if (!denied) return null;
  const shared = artifactsGitDenial(at, shown, denied);
  if (shared || !info) return shared;
  const docs = docsWorktreeOf(real(at));
  if (docs) return `${docs.root} is the worktree of docs session ${docs.name}: git ${shown.join(' ')} is not allowed there (${denied}). gojo docs finish ${docs.name} shows what would be sent; with --apply, after the user confirms, it takes in what teammates pushed to the session's branch on origin, commits, pushes and opens the pull request.`;
  const clone = mainCloneOf(info, at);
  return clone && `${clone.group}/${clone.repo} is a read-only main clone: git ${shown.join(' ')} is not allowed (${denied}). ${createHint(clone)}`;
}

/** True when removing `abs` would remove the repositories root or part of it. */
function removesMainClones(info, abs) {
  const rootDir = real(path.join(info.ws, info.root));
  const target = real(abs);
  return within(rootDir, target) || (within(target, rootDir) && target !== rootDir && path.relative(rootDir, target).split(path.sep).length < 2);
}

/**
 * PreToolUse for Bash: block git writes in a main clone, a docs session's
 * worktree or an organization's artifacts clone (through `guardDenial`, the same
 * allowlist as `gojo worktree guard`), obvious file writes the place does not take
 * (redirections, tee, sed -i, perl -i, mv, rm, cp, touch, mkdir; see
 * guard-places.mjs), and any route to the credentials. A heuristic, not a shell
 * sandbox: constructs the lexer does not model are allowed.
 * gojo artifacts publish asks the user, from anywhere; `sharedArtifacts` tells
 * where a workspace publishes to. A refusal comes before any question.
 */
export function decideBash({ command, cwd, secrets, guardDenial, sharedArtifacts }) {
  const text = String(command || '');
  if (!text.trim()) return null;
  if (text.includes(gatewayTokenPath()) || /\.local\/share\/gojo\/gateway\/token\b/.test(text)) return deny(TOKEN_FILE_DENIAL);
  if (TOKEN_HELPER.test(text)) return deny('gojo mcp token prints the MCP gateway Bearer token for Claude Code itself (headersHelper); do not run it. Use the configured MCP routes instead.');
  const info = findWorkspace(cwd);
  const publish = () => publishQuestion(text, { cwd, lex: (t) => lexShell(t) || naiveSegments(t).map((words) => ({ words })), findWorkspace, sharedArtifacts });
  if (!info) return shellWrites(text, { info, cwd, guardDenial }) || askUser(publish());
  if (/\.gojo\.json\b/.test(text) || (secrets && text.includes(secrets))) {
    return deny('gojo credentials file: do not read it. Credentials are entered by the user through gojo add-mcp / gojo mcp import.');
  }
  if (/\bgojo\s+env\b[^;&|\n]*--export\b/.test(text)) return deny('gojo env --export prints credential values; do not run it.');
  if (AUTOUPDATE_ON.test(text)) return deny('gojo autoupdate on installs a scheduled job that keeps running after this session; only the user may turn it on. Tell them to run gojo autoupdate on, or rely on the session-start refresh.');
  if (TRUST_RECORD.test(text) || TRUST_FLAG.test(text) || TRUST_MODE.test(text) || TRUST_ENV.test(text)) return deny(TRUST_DENIAL);
  const refused = shellWrites(text, { info, cwd, guardDenial });
  if (refused) return refused;
  const mode = DESTRUCTIVE_MODES.includes(info.raw?.guards?.destructive) ? info.raw.guards.destructive : DESTRUCTIVE_DEFAULT;
  const destructive = mode === 'off' ? null : destructiveReason(text, lexShell);
  const reason = destructive && `destructive command: this contains ${destructive}.`;
  if (reason && mode === 'deny') return deny(`${reason} This workspace blocks it (guards.destructive in domain.json); do not run it another way, ask the user to run it.`);
  return askUser(reason, publish());
}

/**
 * The writes of a shell command that the place does not take, segment by segment.
 * `info` is null for a session in no workspace: only an organization's artifacts
 * clone is guarded for it.
 */
function shellWrites(text, { info, cwd, guardDenial }) {
  const lexed = lexShell(text);
  const segments = lexed || naiveSegments(text).map((words) => ({ words, redirects: [] }));
  let dir = path.resolve(cwd || '.');
  for (const { words, redirects } of segments) {
    let tokens = [...words];
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    if (tokens[0] === 'cd' && tokens[1]) { dir = path.resolve(dir, expandHome(tokens[1])); }
    if (lexed) {
      for (const written of writeTargets(words, redirects)) {
        const { target, removes } = written;
        const abs = path.resolve(dir, expandHome(target));
        const clone = mainCloneOf(info, abs);
        for (const place of writtenPlaces(dir, written)) {
          const reason = artifactsDenial(info?.ws || null, cwd || '.', place.target)
            || (info && writeDenial(info, clone, { ...place, did: `this command writes ${target}` }));
          if (reason) return deny(reason);
        }
        if (info && removes && removesMainClones(info, abs)) return deny(`${target} holds read-only main clones under ${info.root}/; gojo does not let an agent remove or move them`);
      }
    }
    if (!tokens.length || tokens[0] === 'cd' || path.basename(tokens[0]) !== 'git') continue;
    tokens = tokens.slice(1);
    const { places, command } = gitPlaces(tokens, dir, guardDenial);
    while (tokens[0] === '-C' && tokens[1]) tokens = tokens.slice(2);
    for (const place of places) {
      const reason = gitDenial(info, place, command, tokens);
      if (reason) return deny(reason);
    }
    if (info && command[0] === 'mv') {
      const { plain } = operands(command.slice(1));
      const moved = plain.length > 1 ? writtenPlaces(places[1].at, { target: plain.at(-1), kind: 'write', sources: plain.slice(0, -1), moves: true }) : [];
      for (const place of moved) { const reason = gitMoveDenial(info, place); if (reason) return deny(reason); }
    }
  }
  return null;
}

export const preToolUseDecision = (decision) => (decision
  ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision.ask ? 'ask' : 'deny', permissionDecisionReason: decision.reason } }
  : null);
