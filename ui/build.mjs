#!/usr/bin/env node
// Build the gojo console bundle into mcp/console/ (committed, shipped in the npm package).
//
//   node ui/build.mjs           rebuild mcp/console/ from ui/src/
//   node ui/build.mjs --check   rebuild in memory and fail if mcp/console/ differs in any byte
//
// Needs `npm ci --prefix ui` first. The output is byte-reproducible: no timestamps, no
// source maps, no absolute paths, content-hashed asset names. build-info.json records
// a sourceDigest over the inputs so the offline test suite (no devDependencies) can tell
// when the committed bundle is stale:
//
//   inputs  = ui/build.mjs, ui/package.json, ui/package-lock.json and every regular file
//             under ui/src/ (names starting with "." skipped), as repo-relative POSIX paths
//   lines   = `<sha256 hex of the file>  <path>\n` per input, sorted bytewise by path
//             (exactly what `sha256sum <path>` prints)
//   digest  = sha256 hex of the concatenated lines
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const UI = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(UI);
const OUT = path.join(ROOT, 'mcp', 'console');
const PUBLIC_PATH = '/_console/assets/';
const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const BUNDLED = ['react', 'react-dom', 'marked', 'mermaid', 'esbuild'];

/** The page itself: loaded on every visit. `totalRaw` is everything in mcp/console/ but the workers. */
export const BUDGET = {
  jsRaw: 300 * 1024,
  jsGzip: 90 * 1024,
  cssGzip: 12 * 1024,
  totalRaw: 450 * 1024,
};

/**
 * The Docs view's Web Workers, one file each and each with a budget of its own.
 * The page starts them only when it needs them: markdown for a Markdown file,
 * mermaid for one with a diagram. The names are known to mcp/engine.py
 * (CONSOLE_WORKER_RE), which serves them with a policy that allows no request.
 */
export const WORKERS = {
  markdown: { raw: 90 * 1024, gzip: 30 * 1024 },
  mermaid: { raw: 3 * 1024 * 1024, gzip: 1100 * 1024 },
};

const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const gzipSize = (data) => zlib.gzipSync(data).length;

function fail(message) {
  console.error(`ui/build.mjs: ${message}`);
  process.exit(1);
}

/** Repo-relative POSIX paths of every sourceDigest input, sorted bytewise. */
export function sourceFiles(root = ROOT) {
  const files = ['ui/build.mjs', 'ui/package.json', 'ui/package-lock.json'];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) files.push(child);
      else throw new Error(`${child}: only regular files and directories are allowed under ui/src`);
    }
  };
  walk('ui/src');
  for (const file of files) {
    if (!SAFE_PATH.test(file)) throw new Error(`${file}: source paths must match ${SAFE_PATH}`);
  }
  return files.sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
}

export function sourceDigest(root = ROOT) {
  const lines = sourceFiles(root).map((file) => `${sha256(fs.readFileSync(path.join(root, file)))}  ${file}\n`);
  return sha256(lines.join(''));
}

/** Sort object keys recursively so build-info.json is stable. */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function checkToolchain() {
  const pkg = readJson(path.join(UI, 'package.json'));
  const versions = {};
  for (const name of BUNDLED) {
    const want = pkg.devDependencies && pkg.devDependencies[name];
    if (!/^\d+\.\d+\.\d+$/.test(String(want))) fail(`ui/package.json must pin ${name} to an exact version`);
    const manifest = path.join(UI, 'node_modules', name, 'package.json');
    if (!fs.existsSync(manifest)) fail(`${name} is not installed: run npm ci --prefix ui`);
    const have = readJson(manifest).version;
    if (have !== want) fail(`${name} ${have} is installed but ui/package.json pins ${want}: run npm ci --prefix ui`);
    versions[name] = have;
  }
  // The lockfile is committed to a public repository and used by CI: every tarball
  // must come from the public registry, never from a machine's private mirror.
  const lock = readJson(path.join(UI, 'package-lock.json'));
  for (const [where, entry] of Object.entries(lock.packages || {})) {
    if (entry.resolved && !entry.resolved.startsWith(PUBLIC_REGISTRY)) {
      fail(`ui/package-lock.json ${where} resolves outside ${PUBLIC_REGISTRY}; reinstall with the registry from ui/.npmrc`);
    }
  }
  return versions;
}

function licenseText(dir) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'LICENCE']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trimEnd();
  }
  return null;
}

/** Full license texts of every npm package that ended up in the bundle, and the notices of code they copied. */
function thirdPartyLicenses(metafiles, jsNames) {
  const packages = new Set();
  for (const input of metafiles.flatMap((metafile) => Object.keys(metafile.inputs))) {
    const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) packages.add(m[1]);
  }
  // Packages with the same text (Mermaid is published as many) share one entry.
  const entries = new Map();
  const rule = '='.repeat(72);
  const parts = [
    `Third-party software bundled into the gojo console (${jsNames.join(', ')}).`,
    'Generated by ui/build.mjs from the packages in the bundle; do not edit.',
    '',
  ];
  for (const name of [...packages].sort()) {
    const dir = path.join(UI, 'node_modules', name);
    const manifest = readJson(path.join(dir, 'package.json'));
    const license = licenseText(dir);
    if (!license) fail(`${name} is bundled but has no LICENSE file to ship`);
    const notices = path.join(dir, 'THIRD_PARTY_NOTICES');
    const text = fs.existsSync(notices) ? `${license}\n\n${fs.readFileSync(notices, 'utf8').replace(/\r\n/g, '\n').trimEnd()}` : license;
    entries.set(text, [...(entries.get(text) || []), `${manifest.name} ${manifest.version} (${manifest.license || 'see below'})`]);
  }
  for (const [text, titles] of entries) parts.push(rule, ...titles, rule, '', text, '');
  return `${parts.join('\n')}\n`.replace(/\n{3,}$/, '\n');
}

async function build() {
  const versions = checkToolchain();
  const esbuild = await import('esbuild');
  const files = new Map();
  const bundle = async (entry, options) => {
    const result = await esbuild.build({
      absWorkingDir: UI,
      entryPoints: [entry],
      bundle: true,
      minify: true,
      platform: 'browser',
      target: 'es2020',
      jsx: 'automatic',
      entryNames: '[name]-[hash]',
      assetNames: '[name]-[hash]',
      outdir: path.join(OUT, 'assets'),
      publicPath: PUBLIC_PATH,
      legalComments: 'none',
      sourcemap: false,
      metafile: true,
      write: false,
      logLevel: 'warning',
      ...options,
    });
    if (result.errors.length) fail('esbuild reported errors');
    const names = [];
    for (const out of result.outputFiles) {
      const rel = path.relative(OUT, out.path).split(path.sep).join('/');
      if (!/^assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(rel)) fail(`unexpected esbuild output ${rel}`);
      files.set(rel, Buffer.from(out.contents));
      names.push(rel);
    }
    return { names, metafile: result.metafile };
  };

  // The workers first: the page gets their hashed addresses as a constant.
  const workers = {};
  const metafiles = [];
  for (const name of Object.keys(WORKERS)) {
    const { names, metafile } = await bundle(`src/workers/${name}.js`, { format: 'iife' });
    if (names.length !== 1 || !names[0].startsWith(`assets/${name}-`)) fail(`expected one file for the ${name} worker, got ${names.join(', ')}`);
    workers[name] = names[0];
    metafiles.push(metafile);
  }
  const page = await bundle('src/main.jsx', {
    format: 'esm',
    define: {
      'process.env.NODE_ENV': '"production"',
      WORKER_URLS: JSON.stringify(Object.fromEntries(Object.entries(workers).map(([name, file]) => [name, PUBLIC_PATH + file.slice('assets/'.length)]))),
    },
  });
  metafiles.push(page.metafile);
  const js = page.names.filter((f) => f.endsWith('.js'));
  const css = page.names.filter((f) => f.endsWith('.css'));
  if (js.length !== 1 || css.length !== 1) fail(`expected one JS and one CSS file, got ${page.names.join(', ')}`);

  const template = fs.readFileSync(path.join(UI, 'src', 'index.html'), 'utf8');
  for (const marker of ['{{CSS}}', '{{JS}}']) {
    if (template.split(marker).length !== 2) fail(`ui/src/index.html must contain ${marker} exactly once`);
  }
  const html = template
    .replace('{{CSS}}', PUBLIC_PATH + css[0].slice('assets/'.length))
    .replace('{{JS}}', PUBLIC_PATH + js[0].slice('assets/'.length));
  files.set('index.html', Buffer.from(html));
  files.set('THIRD-PARTY-LICENSES.txt', Buffer.from(thirdPartyLicenses(metafiles, [js[0], ...Object.values(workers)])));

  for (const [name, data] of files) {
    const text = data.toString('utf8');
    if (/(?:\/private\/|\/Users\/|\/home\/|[A-Z]:\\\\)/.test(text) && name !== 'THIRD-PARTY-LICENSES.txt') {
      fail(`${name} contains what looks like an absolute build path; the bundle must not depend on the checkout location`);
    }
  }

  const info = {
    schema: 1,
    sourceDigest: sourceDigest(ROOT),
    files: Object.fromEntries([...files].map(([name, data]) => [name, { sha256: sha256(data), bytes: data.length }])),
    versions,
  };
  files.set('build-info.json', Buffer.from(`${JSON.stringify(stable(info), null, 2)}\n`));

  const sizes = {
    jsRaw: files.get(js[0]).length,
    jsGzip: gzipSize(files.get(js[0])),
    cssRaw: files.get(css[0]).length,
    cssGzip: gzipSize(files.get(css[0])),
    totalRaw: [...files].reduce((sum, [name, data]) => (Object.values(workers).includes(name) ? sum : sum + data.length), 0),
  };
  const over = Object.keys(BUDGET).filter((key) => sizes[key] > BUDGET[key]).map((k) => `${k} ${sizes[k]} > ${BUDGET[k]}`);
  const workerSizes = Object.entries(workers).map(([name, file]) => {
    const size = { file, raw: files.get(file).length, gzip: gzipSize(files.get(file)) };
    for (const key of ['raw', 'gzip']) if (size[key] > WORKERS[name][key]) over.push(`${name} ${key} ${size[key]} > ${WORKERS[name][key]}`);
    return { ...size, budget: WORKERS[name] };
  });
  if (over.length) fail(`size budget exceeded: ${over.join(', ')}`);
  return { files, sizes, workerSizes, js: js[0], css: css[0] };
}

function listTree(dir, rel = '') {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listTree(path.join(dir, entry.name), child));
    else out.push(child);
  }
  return out.sort();
}

function check(files) {
  const committed = listTree(OUT);
  const problems = [];
  for (const name of committed) {
    if (!files.has(name)) problems.push(`extra file mcp/console/${name}`);
  }
  for (const [name, data] of files) {
    const file = path.join(OUT, name);
    if (!fs.existsSync(file)) problems.push(`missing mcp/console/${name}`);
    else if (!fs.readFileSync(file).equals(data)) problems.push(`differs: mcp/console/${name}`);
  }
  if (problems.length) {
    for (const p of problems) console.error(`  ${p}`);
    fail('mcp/console/ does not match a fresh build of ui/src: run node ui/build.mjs and commit the result');
  }
}

function write(files) {
  if (fs.existsSync(OUT) && fs.lstatSync(OUT).isSymbolicLink()) fail(`${OUT} is a symlink; refusing to write through it`);
  for (const [name, data] of files) {
    const file = path.join(OUT, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  // remove stale hashed assets from earlier builds (mcp/console/ is generated in full)
  for (const name of listTree(OUT)) {
    if (!files.has(name)) fs.rmSync(path.join(OUT, name));
  }
  for (const dir of [path.join(OUT, 'assets')]) {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
}

const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--check');
  if (unknown.length) fail(`unknown argument ${unknown[0]} (usage: node ui/build.mjs [--check])`);
  const { files, sizes, workerSizes, js, css } = await build();
  if (args.includes('--check')) {
    check(files);
    console.log(`ok - mcp/console/ matches a fresh build (${files.size} files, sourceDigest ${JSON.parse(files.get('build-info.json')).sourceDigest.slice(0, 12)})`);
  } else {
    write(files);
    console.log(`wrote mcp/console/ (${files.size} files)`);
  }
  console.log(`  ${js}: ${kib(sizes.jsRaw)} raw, ${kib(sizes.jsGzip)} gzip (budget ${kib(BUDGET.jsRaw)} / ${kib(BUDGET.jsGzip)})`);
  console.log(`  ${css}: ${kib(sizes.cssRaw)} raw, ${kib(sizes.cssGzip)} gzip (budget ${kib(BUDGET.cssGzip)} gzip)`);
  console.log(`  total without workers: ${kib(sizes.totalRaw)} raw (budget ${kib(BUDGET.totalRaw)})`);
  for (const w of workerSizes) console.log(`  ${w.file}: ${kib(w.raw)} raw, ${kib(w.gzip)} gzip (budget ${kib(w.budget.raw)} / ${kib(w.budget.gzip)})`);
}

const invoked = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) {
  main().catch((error) => fail(error && error.stack ? error.stack : String(error)));
}
