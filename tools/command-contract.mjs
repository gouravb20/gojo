#!/usr/bin/env node
// Validate documented gojo invocations without running them. The command and
// arity rules come from the real registry/CLI; shell words come from the same
// lexer as gojo's agent guard. This catches docs drifting away from the CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findCommand } from '../src/commands/registry.mjs';
import { positionalProblem } from '../src/cli/arity.mjs';
import { lexShell, renderManagedBlock } from '../src/agent.mjs';

const GLOBAL_FLAGS = new Map([
  ['--workspace', true], ['-h', false], ['--help', false], ['-v', false], ['--version', false],
]);
const flagPattern = /(^|[\s|[)(])(--?[A-Za-z][\w-]*)/g;

/** Flags documented for a command, and whether each consumes the next word. */
export function documentedFlags(entry) {
  const flags = new Map(GLOBAL_FLAGS);
  for (const usage of [...(entry?.usage || []), ...(entry?.internal || [])]) {
    flagPattern.lastIndex = 0;
    for (const match of usage.matchAll(flagPattern)) {
      const flag = match[2];
      const after = usage.slice(match.index + match[0].length).trimStart();
      // Inside [--flag VALUE], VALUE is another word before the closing
      // bracket. Alternatives and nested options are booleans. Bare internal
      // usage (--git-ssh URL) uses an upper-case or <placeholder> value.
      const takesValue = Boolean(after) && !/^[\]|[(\[]/.test(after)
        && (/^[<A-Z]/.test(after) || /^[\]|[)(]/.test(usage.slice(match.index + match[0].length).trimStart()) === false);
      flags.set(flag, flags.get(flag) || takesValue);
    }
  }
  return flags;
}

/** Expand top-level A|B usage alternatives, preserving their shared prefix. */
function usageAlternatives(line) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '[') depth += 1;
    else if (line[i] === ']') depth -= 1;
    else if (line[i] === '|' && depth === 0) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  if (!parts.length) return [line];
  parts.push(line.slice(start));
  const prefix = parts[0].trim().split(/\s+/).slice(0, -1).join(' ');
  return parts.map((part, i) => (i ? `${prefix} ${part.trim()}` : part.trim()));
}

/**
 * Required positional count from the matching usage line. Runtime arity only
 * rejects strays (optional arguments make the minimum command-specific), but
 * documentation can still be checked against its declared required words.
 */
function missingArgument(entry, cmd, positionals, { allowIncomplete = false } = {}) {
  if (!positionals.length || allowIncomplete) return null;
  let lines = [...(entry.usage || []), ...(entry.internal || []).map((line) => line.split(/\s{3,}/)[0])].flatMap(usageAlternatives);
  for (let level = 0; level < positionals.length && level < 3; level++) {
    const word = positionals[level];
    const matching = lines.filter((line) => {
      const token = line.trim().split(/\s+/)[level + 1];
      if (!token || /^[<[]/.test(token)) return level === 0;
      return token.replace(/[\[\]]/g, '').split('|').includes(word);
    });
    if (matching.length) lines = matching;
    if (!matching.length || lines.every((line) => /^[<[]/.test(line.trim().split(/\s+/)[level + 2] || ''))) break;
  }
  const flags = documentedFlags(entry);
  const counts = [];
  for (const line of lines) {
    let required = line;
    while (/\[[^\[\]]*\](?:\.\.\.)?/.test(required)) required = required.replace(/\[[^\[\]]*\](?:\.\.\.)?/g, '');
    for (const row of variants(required.trim().split(/\s+/))) {
      let count = 0;
      for (let i = 1; i < row.length; i++) {
        const token = row[i];
        if (token.startsWith('-')) {
          if (flags.get(token)) i += 1;
        } else if (token !== '...') count += 1;
      }
      counts.push(count);
    }
  }
  if (counts.length && positionals.length < Math.min(...counts)) {
    return `missing required argument for gojo ${cmd} ${positionals[0]}`;
  }
  return null;
}

function commandProblem(args, { allowIncomplete = false } = {}) {
  if (!args.length) return null;
  const [cmd, ...rest] = args;
  if (cmd.startsWith('-')) {
    for (const arg of rest.length ? [cmd, ...rest] : [cmd]) {
      if (!GLOBAL_FLAGS.has(arg)) return `unknown option '${arg}' for gojo`;
    }
    return null;
  }
  const entry = findCommand(cmd);
  if (!entry) return `unknown command '${cmd}'`;
  if (cmd === 'run' || (cmd === 'worktree' && rest[0] === 'guard')) return null;
  const flags = documentedFlags(entry);
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') break;
    if (arg.startsWith('-') && arg !== '-') {
      const [flag, inline] = arg.split(/=(.*)/s);
      if (!flags.has(flag)) return `unknown option '${flag}' for gojo ${cmd}`;
      if (flags.get(flag) && inline === undefined) {
        if (i + 1 >= rest.length) return allowIncomplete ? null : `${flag} needs a value`;
        i += 1;
      }
    } else positionals.push(arg);
  }
  const problem = positionalProblem(cmd, positionals, { rest, strictSubcommands: true });
  if (!problem) return missingArgument(entry, cmd, positionals, { allowIncomplete });
  if (problem.kind === 'unknown-subcommand') return `unknown subcommand '${problem.strays[0]}' for gojo ${problem.label}`;
  return `unexpected argument '${problem.strays[0]}' for gojo ${problem.label}`;
}

/** Expand command alternatives such as up|down and --json|--shell. */
function variants(args) {
  let rows = [[]];
  for (const arg of args) {
    const parts = arg.includes('|') && !arg.includes('://') ? arg.split('|') : [arg];
    if (rows.length * parts.length > 64) return [args];
    rows = rows.flatMap((row) => parts.map((part) => [...row, part]));
  }
  return rows;
}

function checkGojoArgs(args, options) {
  const normalized = args.map((arg) => arg.replace(/[\[\]]/g, ''));
  const rows = variants(normalized);
  const problems = rows.map((row) => commandProblem(row, options));
  return problems.some((problem) => !problem) ? null : problems[0];
}

/** Every gojo invocation in one shell snippet, including $(gojo ...). */
export function checkShell(snippet, { allowIncomplete = false } = {}) {
  const problems = [];
  let commands = 0;
  const visit = (text) => {
    const segments = lexShell(text);
    if (!segments) return;
    for (const segment of segments) {
      const words = [...segment.words];
      while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
      if (words[0] === 'gojo') {
        commands += 1;
        const problem = checkGojoArgs(words.slice(1), { allowIncomplete });
        if (problem) problems.push(problem);
      }
      for (const word of words) {
        for (const match of word.matchAll(/\$\((gojo\s[^)]*)\)/g)) visit(match[1]);
      }
    }
  };
  // Documentation placeholders such as <repo> are values, not shell
  // redirections. Give them a harmless shell word before lexing.
  visit(String(snippet).trim().replace(/<[^>\n]+>/g, 'PLACEHOLDER'));
  return { commands, problems };
}

function plausibleSnippet(text) {
  const s = text.trim();
  if (!/(?:^|[^\w])gojo\s/.test(s)) return false;
  if (/\s\.\.\.(?:\s|$)/.test(s)) return false;
  // Prose such as "gojo workspace (a directory ...)" and version mentions
  // are inline code, but not shell commands. $(...) is a real substitution.
  if (/\s\([A-Za-z]/.test(s) && !s.includes('$(')) return false;
  if (/(?:^|\s)gojo\s+(?:\d+\.\d+|<command>)(?:\s|$)/.test(s)) return false;
  return true;
}

/** Check one Markdown document. Returned problems carry file/line locations. */
export function checkMarkdown(text, { file = '<markdown>' } = {}) {
  const problems = [];
  let commands = 0;
  const check = (snippet, line, { allowIncomplete = false } = {}) => {
    if (!plausibleSnippet(snippet)) return;
    const result = checkShell(snippet, { allowIncomplete });
    commands += result.commands;
    for (const problem of result.problems) problems.push(`${file}:${line}: ${problem}: ${snippet.trim()}`);
  };
  const lines = String(text).split('\n');
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^\s*```/.test(line);
    if (marker) {
      if (fence) { for (const row of fence.rows) check(row.text, row.line); fence = null; }
      else fence = { rows: [] };
      continue;
    }
    if (fence) {
      fence.rows.push({ text: line.replace(/^\s*\$\s+/, ''), line: i + 1 });
      continue;
    }
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      // Some prose deliberately quotes the invalid command that is rejected.
      if (/\breject(?:ed|s)?\b/i.test(line) || /\bfuture\b.*\bcommand\b/i.test(line)
        || /\b(?:never|do not|don't)\s+(?:run|use|invent)\b/i.test(line)) continue;
      const after = line.slice(match.index + match[0].length);
      // "gojo profile validate checks ..." mentions a command; an inline
      // example with operands is still checked for its required arguments.
      const mention = after.startsWith('.') || /^\s*(?:\((?:since|deprecated)\b|(?:registers?|writes?|checks?|manages?|takes?|accepts?|reports?|lists?|shows?|fails?|keeps?|never|now|does|can|will|has|runs?|creates?|starts?|stops?|uses?|requires?|offers?|prints?|resumes?|refuses?|command|from|through|with|and|or|is|was|are|to|for|in|on|without|after|before|when|while|which|that|this|also|then|still|only|not|no|would|should|must|may|might)\b)/i.test(after);
      check(match[1], i + 1, { allowIncomplete: mention });
    }
  }
  if (fence) for (const row of fence.rows) check(row.text, row.line);
  return { commands, problems };
}

function markdownFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      // cli.md is generated from the registry and checked by tools/cli-docs.mjs;
      // its fenced details are prose, not a shell session.
      else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'cli.md') found.push(file);
    }
  };
  // plugins/gojo/evals is hand-written; plugins/gojo/skills is a generated copy of skills/.
  for (const dir of ['skills', 'docs', path.join('plugins', 'gojo', 'evals')]) if (fs.existsSync(path.join(root, dir))) walk(path.join(root, dir));
  for (const name of ['README.md', 'RUNBOOK.md']) {
    const file = path.join(root, name);
    if (fs.existsSync(file)) found.push(file);
  }
  return found.sort();
}

/** Check all user/agent documentation in a checkout. */
export function checkRepository(root) {
  const documents = markdownFiles(root).map((file) => ({
    file: path.relative(root, file), text: fs.readFileSync(file, 'utf8'),
  }));
  documents.push({ file: 'src/agent.mjs (managed block)', text: renderManagedBlock() });
  const problems = [];
  let commands = 0;
  for (const document of documents) {
    const result = checkMarkdown(document.text, document);
    commands += result.commands;
    problems.push(...result.problems);
  }
  return { documents: documents.length, commands, problems };
}

// Compare real paths: a checkout under a symlinked directory (macOS /var ->
// /private/var) would otherwise make the tool silently do nothing and exit 0.
const invoked = Boolean(process.argv[1]) && (() => {
  try { return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url; } catch { return false; }
})();
if (invoked) {
  const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const result = checkRepository(root);
  if (result.problems.length) {
    process.stderr.write(`${result.problems.join('\n')}\n`);
    process.exit(1);
  }
  process.stdout.write(`ok - ${result.commands} gojo commands checked across ${result.documents} documents\n`);
}
