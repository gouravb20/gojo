#!/usr/bin/env node
// Console UI tests: no browser. Bundles ui/test/tests.jsx (which imports the real
// sources and the API fixtures) with esbuild for Node, then renders every page with
// react-dom/server and exercises the fetch client against a fake fetch.
//
//   npm ci --prefix ui && node ui/test/run.mjs
//
// React runs in development mode here so key/prop warnings surface: any
// console.error or console.warn during a test fails it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI = path.dirname(HERE);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file, out);
    else out.push(file);
  }
  return out;
}

let failed = 0;
let passed = 0;
const ok = (name) => { passed++; console.log(`ok - ${name}`); };
const notOk = (name, error) => {
  failed++;
  console.log(`not ok - ${name}`);
  console.log(String(error && error.stack ? error.stack : error).split('\n').map((l) => `  ${l}`).join('\n'));
};

// ---- static source rules (XSS and CSP friendliness) ------------------------------
const FORBIDDEN = [
  ['dangerouslySetInnerHTML', /dangerouslySetInnerHTML/],
  ['innerHTML', /innerHTML/],
  ['eval(', /\beval\s*\(/],
  ['new Function', /new\s+Function\b/],
  ['style prop', /\sstyle=\{/],
  ['inline handler string', /\son[a-z]+="/],
  ['external URL', /https?:\/\/(?!127\.0\.0\.1[:/])/],
];
{
  const problems = [];
  for (const file of walk(path.join(UI, 'src'))) {
    const rel = path.relative(UI, file);
    const text = fs.readFileSync(file, 'utf8');
    for (const [label, re] of FORBIDDEN) if (re.test(text)) problems.push(`${rel}: ${label}`);
  }
  if (problems.length) notOk('ui/src avoids innerHTML, eval, inline styles/handlers and external URLs', problems.join('\n'));
  else ok('ui/src avoids innerHTML, eval, inline styles/handlers and external URLs');
}

// ---- value hygiene and removed wording (phase M) ---------------------------------
// A variable's value must never reach a log or browser storage: no console.* in ui/src,
// no localStorage, sessionStorage only for the per-tab write token (csrf.js). The
// deprecated alias is gone from the UI: its wording may not appear in ui/src or the bundle.
{
  const problems = [];
  const GONE = ['deprecated alias', 'Legacy URLs', 'no legacy alias'];
  for (const file of walk(path.join(UI, 'src'))) {
    const rel = path.relative(UI, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    // code only: comments may name these
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
    if (/\bconsole\s*\.\s*[a-z]+\s*\(/.test(code)) problems.push(`${rel}: console.*()`);
    if (/localStorage/.test(code)) problems.push(`${rel}: localStorage`);
    if (/sessionStorage/.test(code) && rel !== 'src/main.jsx') problems.push(`${rel}: sessionStorage outside main.jsx (csrf.js gets it as a parameter)`);
    for (const g of GONE) if (text.includes(g)) problems.push(`${rel}: "${g}"`);
  }
  const assets = path.join(path.dirname(UI), 'mcp', 'console', 'assets');
  if (fs.existsSync(assets)) {
    for (const f of fs.readdirSync(assets)) {
      const text = fs.readFileSync(path.join(assets, f), 'utf8');
      for (const g of GONE) if (text.includes(g)) problems.push(`mcp/console/assets/${f}: "${g}"`);
    }
  }
  if (problems.length) notOk('no console.*, localStorage or alias wording in ui/src and the bundle', problems.join('\n'));
  else ok('no console.*, localStorage or alias wording in ui/src and the bundle');
}

// ---- bundle and run the rendered tests ------------------------------------------
if (!fs.existsSync(path.join(UI, 'node_modules', 'esbuild'))) {
  console.error('ui/test/run.mjs: devDependencies missing: run npm ci --prefix ui');
  process.exit(1);
}
const require = createRequire(path.join(UI, 'package.json'));
const esbuild = require('esbuild');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-console-ui-test-'));
try {
  const outfile = path.join(tmp, 'tests.cjs');
  await esbuild.build({
    absWorkingDir: UI,
    entryPoints: ['test/tests.jsx'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"', WORKER_URLS: '{"markdown":"/markdown.js","mermaid":"/mermaid.js"}' },
    loader: { '.md': 'text' },
    outfile,
    logLevel: 'warning',
  });
  const { tests } = createRequire(outfile)(outfile);
  for (const { name, fn } of tests) {
    const logged = [];
    const saved = { error: console.error, warn: console.warn };
    console.error = (...args) => logged.push(args.map(String).join(' '));
    console.warn = console.error;
    try {
      await fn();
      if (logged.length) throw new Error(`console output during the test:\n${logged.join('\n')}`);
      console.error = saved.error; console.warn = saved.warn;
      ok(name);
    } catch (error) {
      console.error = saved.error; console.warn = saved.warn;
      notOk(name, error);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
