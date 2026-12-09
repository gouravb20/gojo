// The user's own ~/.ssh/config entries, including the files it Includes.
//
// gojo's marked blocks (ssh/config.mjs) add an IdentityFile for a provider's
// hosts, but IdentityFile lines ACCUMULATE across every matching block, so a
// `Host *` entry elsewhere still offers its key too. To make a pin exclusive
// the other entry has to change. That is the user's own file, so the edit is
// minimal, shown first, made only after a yes, and backed up:
//
//   Host *                          Host * !github.com !ssh.github.com
//     IdentityFile ~/.ssh/id_ed25519  IdentityFile ~/.ssh/id_ed25519
//
// The original line is commented out and the key is re-offered to the hosts
// that still need it in a block appended to the same file (IdentityFile
// accumulates, so its position does not matter). Everything else in the entry
// keeps applying to the pinned hosts. Match blocks, conditionally Included
// entries and Host lines that already negate patterns are reported, not edited.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stateDir } from '../core/env.mjs';
import { sshConfigFile } from './config.mjs';

const OPEN = /^\s*# >>> gojo ssh [a-z-]+ >>>/;
const CLOSE = /^\s*# <<< gojo ssh [a-z-]+ <<</;
const unquote = (v) => v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim();
const wildcard = (p) => /[*?]/.test(p);

/**
 * Split Host/Include arguments without losing quotes or introducing comment
 * text as an argument. A # at the start of an unquoted word begins a comment.
 * Quotes and escapes stay in each token: IdentityFile needs its original token
 * when it is written back, especially when its path contains spaces.
 */
function configTokens(value) {
  const tokens = [];
  let token = '';
  let quote = '';
  let escaped = false;
  for (const ch of value) {
    if (escaped) { token += ch; escaped = false; continue; }
    if (ch === '\\') { token += ch; escaped = true; continue; }
    if (quote) { token += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { token += ch; quote = ch; continue; }
    if (ch === '#' && !token) break;
    if (/\s/.test(ch)) {
      if (token) { tokens.push(token); token = ''; }
      continue;
    }
    token += ch;
  }
  if (token) tokens.push(token);
  return tokens;
}

function patternRegExp(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}

/** OpenSSH Host patterns: any positive match, unless a !pattern matches too. */
export function hostMatches(patterns, host) {
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    if (!patternRegExp(negated ? raw.slice(1) : raw).test(host)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

/** An IdentityFile value as a path, with ~ and the tokens ssh -G expands. null when it has others. */
function identityPath(value, { home, host }) {
  let v = unquote(value).replace(/%%/g, '').replace(/%d/g, home).replace(/%h/g, host || '');
  if (v === '~' || v.startsWith('~/')) v = path.join(home, v.slice(1));
  if (/%/.test(v)) return null;
  return path.isAbsolute(v) ? path.normalize(v) : path.resolve(home, v);
}

/** Expand one Include argument (relative paths and globs are resolved in ~/.ssh). */
function includeFiles(arg, home) {
  let pattern = unquote(arg);
  if (pattern === '~' || pattern.startsWith('~/')) pattern = path.join(home, pattern.slice(1));
  else if (!path.isAbsolute(pattern)) pattern = path.join(home, '.ssh', pattern);
  const segments = pattern.split(path.sep);
  let dirs = [segments[0] === '' ? path.sep : ''];
  for (const segment of segments.slice(segments[0] === '' ? 1 : 0)) {
    if (!segment) continue;
    const next = [];
    for (const dir of dirs) {
      if (!wildcard(segment)) { next.push(path.join(dir, segment)); continue; }
      let names = [];
      try { names = fs.readdirSync(dir || '.'); } catch { continue; }
      const re = patternRegExp(segment);
      for (const name of names.filter((n) => re.test(n))) next.push(path.join(dir, name));
    }
    dirs = next;
  }
  return dirs;
}

/**
 * Parse ~/.ssh/config and its Include files. Each entry is one IdentityFile
 * line: { file, line, text, value, path, patterns, kind, gojo, conditional,
 * conditions }, where `kind` is 'host' or 'match', `patterns` are the local
 * Host patterns ([] for a Match), and `value` retains the original quoting.
 * `conditions` carries every enclosing Host/Include condition; `conditional`
 * marks an entry below an Include inside a Host or Match block.
 */
export function readConfigTree({ home = os.homedir(), host = '' } = {}) {
  const files = [];
  const seen = new Set();
  const visit = (file, depth, inherited = { kind: 'host', patterns: ['*'], line: 0 }, ancestors = []) => {
    let real;
    try { real = fs.realpathSync(file); } catch { return; }
    // The same file can be Included under two different conditions. Parse it
    // once per condition, while still breaking recursive Include loops.
    const conditionKey = JSON.stringify(ancestors.map((c) => [c.kind, c.patterns]));
    const seenKey = `${real}\0${inherited.kind}\0${inherited.patterns.join(' ')}\0${conditionKey}`;
    if (seen.has(seenKey) || depth > 8) return;
    seen.add(seenKey);
    let text;
    try { text = fs.readFileSync(real, 'utf8'); } catch { return; }
    const record = { file, real, text, entries: [], includes: [] };
    files.push(record);
    let header = { ...inherited };
    let gojo = false;
    text.split('\n').forEach((line, i) => {
      if (OPEN.test(line)) { gojo = true; return; }
      if (CLOSE.test(line)) { gojo = false; return; }
      const hostLine = /^\s*Host\s+(.+?)\s*$/i.exec(line);
      if (hostLine) {
        header = { kind: 'host', patterns: configTokens(hostLine[1]).map(unquote), line: i + 1 };
        return;
      }
      if (/^\s*Match\s+/i.test(line)) {
        header = { kind: 'match', patterns: [], line: i + 1 };
        return;
      }
      const include = /^\s*Include\s+(.+?)\s*$/i.exec(line);
      if (include) {
        // A conditional Include stays under its enclosing condition for the
        // whole child file, even across child Host/Match lines. The parent's
        // local header resumes after the Include. Editing such a shared file
        // could affect unrelated inclusion sites, so plans skip every entry.
        const universal = header.kind === 'host' && header.patterns.length > 0 && header.patterns.every((p) => p === '*');
        const conditions = universal ? ancestors : [...ancestors, { kind: header.kind, patterns: header.patterns }];
        for (const argument of configTokens(include[1])) {
          for (const child of includeFiles(argument, home)) {
            record.includes.push({ file: child, header: { ...header }, conditions });
          }
        }
        return;
      }
      const identity = /^\s*IdentityFile\s+(.+?)\s*$/i.exec(line);
      if (!identity || /^\s*#/.test(line)) return;
      const value = configTokens(identity[1]).join(' ');
      if (!value) return;
      const conditions = [...ancestors, { kind: header.kind, patterns: header.patterns }];
      record.entries.push({
        file, line: i + 1, text: line, value,
        path: identityPath(value, { home, host }),
        patterns: header.patterns, kind: conditions.some((c) => c.kind === 'match') ? 'match' : 'host', gojo,
        conditional: ancestors.length > 0, conditions,
      });
    });
    for (const child of record.includes) visit(child.file, depth + 1, child.header, child.conditions);
  };
  visit(sshConfigFile(home), 0);
  return files;
}

/** IdentityFile entries that apply to `host` (Match blocks are returned too, flagged by kind). */
export function identityEntries(host, { home = os.homedir(), file } = {}) {
  const tree = readConfigTree({ home, host });
  const wanted = file ? path.resolve(home, file) : null;
  return tree.flatMap((f) => f.entries).filter((e) => !e.gojo
    && (e.kind === 'match' || (e.conditions || [{ kind: 'host', patterns: e.patterns }])
      .every((c) => c.kind === 'host' && hostMatches(c.patterns, host)))
    && (!wanted || (e.path && e.path === wanted)));
}

/** Identity files the user's own config explicitly names for `host`, in order. */
export function configuredIdentities(host, options = {}) {
  return identityEntries(host, options).filter((e) => e.kind === 'host' && e.path);
}

/**
 * Work out how to stop `entries` offering their key to `pinnedHosts`.
 * Returns { edits: [{ file, comments: [{line, from, to}], append: [lines] }],
 * skipped: [{ entry, reason }] }. Nothing is written here.
 */
export function planIdentityExclusion(entries, pinnedHosts) {
  const byFile = new Map();
  const skipped = [];
  for (const entry of entries) {
    const lower = pinnedHosts.map((h) => h.toLowerCase());
    if (entry.kind === 'match') { skipped.push({ entry, reason: 'it is inside a Match block' }); continue; }
    if (entry.conditional) { skipped.push({ entry, reason: 'it is from an Include inside a Host or Match block' }); continue; }
    if (entry.patterns.some((p) => p.startsWith('!'))) { skipped.push({ entry, reason: 'its Host line already uses negated patterns' }); continue; }
    if (entry.patterns.some((p) => p.includes('%') || p.includes('='))) { skipped.push({ entry, reason: 'its Host line uses tokens' }); continue; }
    const remaining = entry.patterns.filter((p) => !lower.includes(p.toLowerCase()));
    // A wildcard still matches the pinned hosts, so negate them explicitly.
    const patterns = remaining.some(wildcard) ? [...remaining, ...lower.map((h) => `!${h}`)] : remaining;
    const append = patterns.length
      ? [`# gojo: ${pinnedHosts.join(' ')} have their own key; this one is for the other hosts`,
        `Host ${patterns.join(' ')}`,
        `  IdentityFile ${entry.value}`]
      : [];
    if (!byFile.has(entry.file)) byFile.set(entry.file, { file: entry.file, comments: [], append: [] });
    const edit = byFile.get(entry.file);
    edit.comments.push({ line: entry.line, from: entry.text, to: `# gojo: ${entry.text.trim().replace(/^#+\s*/, '')}` });
    if (append.length) edit.append.push(...append);
  }
  return { edits: [...byFile.values()], skipped };
}

/** Human-readable form of a plan: the lines as they would be edited. */
export function describeExclusion(plan, { tilde = (f) => f } = {}) {
  const lines = [];
  for (const edit of plan.edits) {
    for (const c of edit.comments) lines.push(`  ${tilde(edit.file)}:${c.line}: ${c.from.trim()}`, `      -> ${c.to}`);
    if (edit.append.length) lines.push(`      -> ${edit.append.slice(1).join(' | ')}`);
  }
  for (const s of plan.skipped) {
    lines.push(`  ${tilde(s.entry.file)}:${s.entry.line}: ${s.entry.text.trim()}`, `      -> left alone (${s.reason})`);
  }
  return lines;
}

/** A backup outside ~/.ssh, so even `Include config.d/*` cannot read it. */
function backupPath(file) {
  const digest = createHash('sha256').update(file).digest('hex').slice(0, 16);
  return path.join(stateDir(), 'ssh-config-backups', `${path.basename(file)}-${digest}.gojo-backup`);
}

/**
 * Apply a plan from planIdentityExclusion. Each changed file keeps its mode and
 * is first copied once into gojo's state directory (never beside an Include
 * glob); writes go through a temp file and a rename, and a symlinked config is
 * followed. Returns { changed: [files], backups: Map(file -> backup path) }.
 */
export function applyIdentityExclusion(plan, { home = os.homedir() } = {}) {
  const changed = [];
  const backups = new Map();
  for (const edit of plan.edits) {
    if (!edit.comments.length) continue;
    let file = edit.file;
    let text;
    let mode = 0o600;
    try {
      file = fs.realpathSync(file);
      text = fs.readFileSync(file, 'utf8');
      mode = fs.statSync(file).mode & 0o777;
    } catch { continue; }
    const lines = text.split('\n');
    let touched = false;
    for (const c of edit.comments) {
      const i = c.line - 1;
      if (lines[i] !== c.from) continue; // the file changed since the plan; leave it alone
      lines[i] = c.to;
      touched = true;
    }
    if (!touched) continue;
    let next = lines.join('\n');
    if (edit.append.length) next = `${next.replace(/\n*$/, '\n')}\n${edit.append.join('\n')}\n`;
    const backup = backupPath(file);
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, text, { mode });
    const temp = `${file}.gojo-${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, next, { mode });
      fs.chmodSync(temp, mode);
      fs.renameSync(temp, file);
      changed.push(edit.file);
      backups.set(edit.file, backup);
    } catch (e) {
      fs.rmSync(temp, { force: true });
      throw e;
    }
  }
  return { changed, backups };
}
