#!/usr/bin/env node
// Add the imports a module is missing. Pairs with tools/check-names.sh:
//   node tools/add-imports.mjs                 # fix every file check-names flags
//   node tools/add-imports.mjs FILE NAME...    # import these names into FILE
// Each name is looked up among the exports of src/**/*.mjs (and a few Node
// built-ins); it is refused when no module or more than one exports it.
// Imports merge into an existing `import { ... } from '<spec>'` line.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BUILTINS = {
  spawnSync: 'node:child_process', spawn: 'node:child_process', execFileSync: 'node:child_process',
  fileURLToPath: 'node:url', pathToFileURL: 'node:url',
};
const DEFAULTS = { fs: 'node:fs', path: 'node:path', os: 'node:os', crypto: 'node:crypto', readline: 'node:readline/promises' };

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.name.endsWith('.mjs') ? [p] : [];
  });
}
const exporters = new Map();
for (const file of walk(path.join(ROOT, 'src'))) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(/^export (?:async function|function|const|let|class) ([A-Za-z_$][\w$]*)/gm)) {
    (exporters.get(m[1]) || exporters.set(m[1], []).get(m[1])).push(file);
  }
  for (const m of text.matchAll(/^export \{([^}]*)\}/gm)) {
    for (const n of m[1].split(',').map((s) => s.trim().split(/\s+as\s+/).pop()).filter(Boolean)) {
      (exporters.get(n) || exporters.set(n, []).get(n)).push(file);
    }
  }
}

// Where gojo.mjs imports each name from: the tie-breaker when several modules
// export one, so moved code keeps using the exact binding it used before.
const entryImports = new Map();
for (const m of fs.readFileSync(path.join(ROOT, 'gojo.mjs'), 'utf8').matchAll(/^import \{([^}]*)\} from '(\.\/src\/[^']+)';$/gm)) {
  for (const n of m[1].split(',').map((s) => s.trim()).filter(Boolean)) entryImports.set(n, path.join(ROOT, m[2]));
}

function addImports(file, names) {
  let text = fs.readFileSync(file, 'utf8');
  const bySpec = new Map();
  const defaults = [];
  for (const name of names) {
    if (DEFAULTS[name]) { defaults.push(name); continue; }
    let spec = BUILTINS[name];
    if (!spec) {
      let from = (exporters.get(name) || []).filter((f) => path.resolve(f) !== path.resolve(file));
      if (from.length > 1 && entryImports.has(name)) from = from.filter((f) => path.resolve(f) === path.resolve(entryImports.get(name)));
      if (from.length !== 1) throw new Error(`${path.relative(ROOT, file)}: ${name} is exported by ${from.length ? from.map((f) => path.relative(ROOT, f)).join(', ') : 'no module'}`);
      spec = path.relative(path.dirname(file), from[0]).split(path.sep).join('/');
      if (!spec.startsWith('.')) spec = `./${spec}`;
    }
    (bySpec.get(spec) || bySpec.set(spec, []).get(spec)).push(name);
  }
  for (const name of defaults) {
    const line = `import ${name} from '${DEFAULTS[name]}';`;
    if (!text.includes(line)) text = insertImport(text, line);
  }
  for (const [spec, list] of bySpec) {
    const re = new RegExp(`^import \\{([^}]*)\\} from '${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}';$`, 'm');
    const m = re.exec(text);
    const all = [...new Set([...(m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : []), ...list])].sort((a, b) => a.localeCompare(b));
    const line = `import { ${all.join(', ')} } from '${spec}';`;
    text = m ? text.replace(re, line) : insertImport(text, line);
  }
  fs.writeFileSync(file, text);
  console.log(`${path.relative(ROOT, file)}: imported ${names.join(', ')}`);
}

/** After the last single-line import (node: built-ins sort first), else after the header comment. */
function insertImport(text, line) {
  const imports = [...text.matchAll(/^import .*;$/gm)];
  if (imports.length) {
    const last = imports.at(-1);
    const end = last.index + last[0].length;
    return `${text.slice(0, end)}\n${line}${text.slice(end)}`;
  }
  const header = /^(?:\/\/.*\n)*/.exec(text)[0];
  return `${header}${line}\n${text.slice(header.length)}`;
}

const [file, ...names] = process.argv.slice(2);
if (file) addImports(path.resolve(file), names);
else {
  const r = spawnSync('bash', [path.join(ROOT, 'tools', 'check-names.sh')], { encoding: 'utf8', cwd: ROOT });
  const missing = new Map();
  for (const m of (r.stdout || '').matchAll(/^(\S+?)\(\d+,\d+\): error TS(?:2304|2552|2593): Cannot find name '([^']+)'/gm)) {
    (missing.get(m[1]) || missing.set(m[1], new Set()).get(m[1])).add(m[2]);
  }
  if (!missing.size) { console.log('nothing to import'); process.exit(r.status === 0 ? 0 : 1); }
  for (const [f, set] of missing) addImports(path.join(ROOT, f), [...set]);
}
