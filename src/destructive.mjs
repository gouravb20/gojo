// Which shell commands are hard to undo. decideBash asks (or denies, see the
// `guards.destructive` setting) before an agent runs one in a gojo workspace.
// A net for mistakes, not a sandbox: script files, aliases, other languages and
// here-document bodies are not inspected, and unlexable text is let through.
import path from 'node:path';

export const DESTRUCTIVE_MODES = ['ask', 'deny', 'off'];
export const DESTRUCTIVE_DEFAULT = 'ask';

const MAX_DEPTH = 5;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// Commands that run the command after them, with their options that take a value.
const RUNNERS = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'], doas: ['-u', '-C'], env: ['-u', '-C', '--unset', '--chdir'],
  nohup: [], command: [], builtin: [], exec: ['-a'], time: ['-o', '-f'], nice: ['-n'], timeout: ['-s', '-k', '--signal', '--kill-after'],
  xargs: ['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a', '-J', '-R', '-S'],
};
// Folders a build or package manager recreates. `bin` is left out: it is often source.
const REBUILT = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'obj', 'coverage', '__pycache__', '.pytest_cache',
  '.ruff_cache', '.mypy_cache', '.tox', '.venv', 'venv', '.next', '.nuxt', '.turbo', '.gradle', '.cache']);
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'duckdb', 'snowsql', 'cqlsh', 'clickhouse-client', 'bq']);
const SQL_LOSS = /\b(?:drop\s+(?:table|database|schema|view|column)|delete\s+from|truncate\s+(?:table\s+)?[\w`"[])/i;
const HOOKED_GIT = new Set(['commit', 'push', 'merge', 'rebase', 'am', 'cherry-pick', 'revert', 'pull']);

/** A plain relative path (no glob, variable or `..`) to a folder that is rebuilt anyway. */
function isRebuilt(target) {
  if (/[$*?[~`]/.test(target) || path.isAbsolute(target)) return false;
  const parts = target.split('/').filter((p) => p && p !== '.');
  return parts.length > 0 && !parts.includes('..') && REBUILT.has(parts[parts.length - 1]);
}

/** Drop leading assignments and runners (sudo, env, xargs, ...) so words[0] is the program that acts. */
function unwrap(words) {
  let rest = [...words];
  for (;;) {
    if (rest.length && /^[A-Za-z_]\w*=/.test(rest[0])) { rest.shift(); continue; }
    const name = rest.length ? path.basename(rest[0]) : '';
    if (!Object.hasOwn(RUNNERS, name)) return rest;
    rest.shift();
    while (rest.length && rest[0].startsWith('-')) if (RUNNERS[name].includes(rest.shift())) rest.shift();
    if (name === 'timeout') rest.shift();
  }
}

/** True when a short-option cluster in `args` holds `letter` before an option that takes a value. */
function hasShort(args, letter, withValue = '') {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') return false;
    if (!/^-[A-Za-z]/.test(args[i])) continue;
    for (let j = 1; j < args[i].length; j++) {
      if (args[i][j] === letter) return true;
      if (withValue.includes(args[i][j])) { if (j === args[i].length - 1) i++; break; }
    }
  }
  return false;
}

function rmReason(args) {
  const recursive = hasShort(args, 'r') || hasShort(args, 'R') || args.includes('--recursive');
  const forced = hasShort(args, 'f') || args.includes('--force');
  const targets = args.filter((a) => !a.startsWith('-'));
  return recursive && forced && !(targets.length && targets.every(isRebuilt)) ? 'a recursive forced delete (rm -rf)' : null;
}

function gitReason(words) {
  const args = [...words];
  let hooksOff = false;
  while (args.length && args[0].startsWith('-')) {
    const option = args.shift();
    if (option === '-c' && /^core\.hookspath=/i.test(args[0] || '')) hooksOff = true;
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option)) args.shift();
  }
  const sub = args.shift();
  // -m "text" and friends: the value is prose, never an option.
  const options = args.filter((a, i) => !['-m', '--message', '-F', '--file', '-o', '--push-option'].includes(args[i - 1]));
  if (HOOKED_GIT.has(sub) && (hooksOff || options.includes('--no-verify') || (sub === 'commit' && hasShort(args, 'n', 'mFCctS')))) {
    return 'a git command that skips the git hooks';
  }
  if (sub !== 'push') return null;
  if (hasShort(options, 'f', 'o') || options.some((a) => /^--force(?:-with-lease|-if-includes)?(?:=|$)/.test(a) || /^\+./.test(a))) return 'a force push';
  if (hasShort(options, 'd', 'o') || options.some((a) => ['--delete', '--prune', '--mirror'].includes(a) || /^:./.test(a))) return 'a push that deletes remote branches';
  return null;
}

function cloudReason(name, args) {
  const verbs = args.filter((a) => !a.startsWith('-'));
  const recursive = hasShort(args, 'r') || hasShort(args, 'R') || args.includes('--recursive');
  if (name === 'bq' && verbs[0] === 'rm') return 'a BigQuery delete (bq rm)';
  if (name === 'gsutil' && (verbs[0] === 'rb' || (verbs[0] === 'rm' && recursive))) return 'a Cloud Storage delete';
  if (name === 'gcloud' && verbs[0] === 'storage' && ((verbs[1] === 'rm' && recursive) || (verbs[1] === 'buckets' && verbs[2] === 'delete'))) return 'a Cloud Storage delete';
  if (name === 'aws' && verbs[0] === 's3' && (verbs[1] === 'rb' || (verbs[1] === 'rm' && args.includes('--recursive')))) return 'an S3 delete';
  return null;
}

/** The commands inside $(...) and `...` in a word: they run too. */
const substitutions = (word) => [...word.matchAll(/\$\(([\s\S]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2]);

/**
 * The simple commands of `text` in order, with those inside $(...), eval and
 * `sh -c "..."`: { name, args, words, depth }, `name` and `args` without leading
 * assignments and runners, `words` as written. `lex` is agent.mjs's lexShell,
 * passed in so the two modules do not import each other.
 */
export function* commandsIn(text, lex, depth = 0) {
  if (depth > MAX_DEPTH) return;
  for (const { words } of lex(text) || []) {
    for (const inner of words.flatMap(substitutions)) yield* commandsIn(inner, lex, depth + 1);
    const [program, ...args] = unwrap(words);
    if (!program) continue;
    const name = path.basename(program);
    yield { name, args, words, depth };
    if (name === 'eval') yield* commandsIn(args.join(' '), lex, depth + 1);
    else if (SHELLS.has(name)) {
      const at = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      if (at >= 0) yield* commandsIn(args[at + 1] || '', lex, depth + 1);
    }
  }
}

/** Why `text` is destructive, as a noun phrase, or null. */
export function destructiveReason(text, lex) {
  for (const { name, args } of commandsIn(text, lex)) {
    let reason = null;
    if (name === 'rm') reason = rmReason(args);
    else if (name === 'git') reason = gitReason(args);
    else if (name === 'find') {
      const at = args.findIndex((a) => /^-(?:exec|ok)(?:dir)?$/.test(a));
      if (at >= 0) { const [inner, ...rest] = unwrap(args.slice(at + 1)); if (path.basename(inner || '') === 'rm') reason = rmReason(rest); }
    } else {
      reason = cloudReason(name, args);
      if (!reason && SQL_CLIENTS.has(name) && SQL_LOSS.test(args.join(' '))) reason = 'SQL that drops, deletes or truncates data';
    }
    if (reason) return reason;
  }
  return null;
}
