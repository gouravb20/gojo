#!/usr/bin/env node
// Move top-level declarations out of gojo.mjs (or --from FILE) into a module,
// exporting them there and importing them back. A refactoring aid for the
// restructure; it never changes what the code does, only where it lives.
//   node tools/move-decls.mjs src/core/env.mjs readEnv cfg setEnvKey
//   node tools/move-decls.mjs --from src/a.mjs src/b.mjs name ...
// A declaration runs from its line (with the doc comment directly above it)
// to the line before the next top-level statement. `let` bindings are refused
// (importers cannot assign to them) unless --let is given and nothing left in
// the source assigns them. Run tools/check-names.sh afterwards; it
// lists what the moved code still needs to import.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
let from = 'gojo.mjs';
let allowLet = false; // --let: move let bindings too, when nothing left behind assigns them
for (;;) {
  if (args[0] === '--from') { from = args[1]; args.splice(0, 2); continue; }
  if (args[0] === '--let') { allowLet = true; args.shift(); continue; }
  break;
}
const [target, ...names] = args;
if (!target || !names.length) { console.error('usage: move-decls.mjs [--from FILE] TARGET NAME...'); process.exit(2); }

const lines = fs.readFileSync(from, 'utf8').split('\n');
const DECL = /^(export )?(async function|function|const|let|class) ([A-Za-z_$][\w$]*)\b/;
const topLevel = (line) => line !== '' && !/^[\s})\]`]/.test(line);
const isComment = (line) => /^(\/\/|\/\*|\s\*)/.test(line);
const isBanner = (line) => /^\/\/ ─/.test(line);

function blockOf(name) {
  const at = lines.findIndex((line) => DECL.exec(line)?.[3] === name);
  if (at < 0) throw new Error(`${name}: no top-level declaration in ${from}`);
  if (DECL.exec(lines[at])[2] === 'let' && !allowLet) throw new Error(`${name}: a let binding; importers cannot assign it (pass --let if only moved code assigns it)`);
  let start = at;
  while (start > 0 && isComment(lines[start - 1]) && !isBanner(lines[start - 1])) start -= 1;
  let end = at + 1;
  // a top-level line (code or comment) starts the next item; keep blanks out
  while (end < lines.length && !topLevel(lines[end])) end += 1;
  while (end > at + 1 && lines[end - 1] === '') end -= 1;
  return { start, end, exported: Boolean(DECL.exec(lines[at])[1]), at };
}

const blocks = names.map((name) => ({ name, ...blockOf(name) })).sort((a, b) => a.start - b.start);
for (let i = 1; i < blocks.length; i += 1) {
  if (blocks[i].start < blocks[i - 1].end) throw new Error(`${blocks[i - 1].name} and ${blocks[i].name} overlap`);
}
const moved = blocks.map((b) => lines.slice(b.start, b.end).map((line, i) => (b.start + i === b.at && !b.exported ? `export ${line}` : line)).join('\n'));

// remove from the source, collapsing the blank lines left behind
const keep = lines.filter((_, i) => !blocks.some((b) => i >= b.start && i < b.end));
for (const b of blocks) {
  if (DECL.exec(lines[b.at])[2] !== 'let') continue;
  const assigns = new RegExp(`(?<![.\\w$])${b.name}\\s*(=(?!=)|\\+\\+|--|[-+*/|&]=)`);
  const where = keep.findIndex((line) => assigns.test(line));
  if (where >= 0) throw new Error(`${b.name}: still assigned in ${from} (${keep[where].trim()}); it cannot move as an import`);
}
let source = keep.join('\n').replace(/\n{3,}/g, '\n\n');

// import back into the source
let spec = path.relative(path.dirname(from), target).split(path.sep).join('/');
if (!spec.startsWith('.')) spec = `./${spec}`;
const importRe = new RegExp(`^import \\{([^}]*)\\} from '${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}';$`, 'm');
const existing = importRe.exec(source);
const all = [...new Set([...(existing ? existing[1].split(',').map((s) => s.trim()).filter(Boolean) : []), ...names])].sort((a, b) => a.localeCompare(b));
const statement = `import { ${all.join(', ')} } from '${spec}';`;
if (existing) source = source.replace(importRe, statement);
else {
  const imports = [...source.matchAll(/^import .*;$/gm)];
  const last = imports.at(-1);
  if (!last) throw new Error(`${from}: no import statement to place the new one after`);
  const endOfLast = last.index + last[0].length;
  source = `${source.slice(0, endOfLast)}\n${statement}${source.slice(endOfLast)}`;
}
fs.writeFileSync(from, source);

// append to the target
const prior = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').replace(/\n*$/, '\n') : '';
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, `${prior}${prior ? '\n' : ''}${moved.join('\n\n')}\n`);
console.log(`moved ${names.length} declaration(s) from ${from} to ${target}`);
