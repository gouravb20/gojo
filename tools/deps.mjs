#!/usr/bin/env node
// Which other top-level names of gojo.mjs (or --from FILE) a set of
// declarations uses. A planning aid for moving code: a candidate module may
// only use names that are already in lower modules or that move with it.
//   node tools/deps.mjs readDomainLock jsonSha256 ...
//   node tools/deps.mjs --users loadDomain     # who uses these names instead
// Identifier matching is textual (strings and comments are stripped first), so
// treat the output as a close approximation and confirm with check-names.sh.
import fs from 'node:fs';

const args = process.argv.slice(2);
let from = 'gojo.mjs';
let users = false;
for (;;) {
  if (args[0] === '--from') { from = args[1]; args.splice(0, 2); continue; }
  if (args[0] === '--users') { users = true; args.shift(); continue; }
  break;
}
const lines = fs.readFileSync(from, 'utf8').split('\n');
const DECL = /^(export )?(async function|function|const|let|class) ([A-Za-z_$][\w$]*)\b/;
const topLevel = (line) => line !== '' && !/^[\s})\]`]/.test(line);

const blocks = new Map();
lines.forEach((line, at) => {
  const m = DECL.exec(line);
  if (!m) return;
  let end = at + 1;
  while (end < lines.length && !topLevel(lines[end])) end += 1;
  blocks.set(m[3], { kind: m[2], text: strip(lines.slice(at, end).join('\n')) });
});

function strip(code) {
  // drop comments, then string and template text (keeping ${...} expressions)
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, "''")
    .replace(/`(?:\\.|\$\{[^}]*\}|[^`\\])*`/g, (t) => t.replace(/(^`|\}).*?(\$\{|`$)/gs, ' '));
}
const uses = (name, text) => new RegExp(`(?<![.\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text);

const set = new Set(args);
for (const n of set) if (!blocks.has(n)) { console.error(`${n}: no top-level declaration in ${from}`); process.exit(2); }
if (users) {
  const out = [...blocks].filter(([n, b]) => !set.has(n) && [...set].some((s) => uses(s, b.text))).map(([n]) => n);
  console.log(out.join(' '));
} else {
  const need = new Set();
  for (const n of set) for (const [other] of blocks) if (!set.has(other) && uses(other, blocks.get(n).text.replace(DECL, ''))) need.add(other);
  console.log([...need].sort().join(' '));
}
