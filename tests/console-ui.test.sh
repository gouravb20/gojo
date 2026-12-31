#!/bin/bash
# The committed console bundle (mcp/console/) against its sources and the
# console security rules, offline, plain Node, no devDependencies:
#   - build-info.json's sourceDigest is recomputed here (independently of
#     ui/build.mjs) over ui/build.mjs, ui/package.json, ui/package-lock.json and
#     ui/src/** ("<sha256>  <path>\n" lines sorted bytewise, then sha256), so a
#     source edit without `node ui/build.mjs` fails as a stale bundle;
#   - every shipped file matches its sha256/bytes, nothing unlisted ships;
#   - index.html: two same-origin tags, no inline script/style, no on*= handler,
#     no external URL; the JS: no eval(/new Function, no source map, no build
#     path; the app sources: no dangerouslySetInnerHTML/innerHTML/eval;
#   - size budget: JS <= 90 KiB gzip and 300 KiB raw, CSS <= 12 KiB gzip,
#     mcp/console/ without the workers <= 450 KiB raw; the two Web Workers of the
#     Docs view (markdown, mermaid) are files of their own, each with its own budget,
#     that the page loads only when it needs them;
#   - npm pack ships mcp/console/ and nothing from ui/.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-console-ui.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-console-ui.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
mkdir -p "$R/home"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json"
export GOJO_CONFIG_HOME="$R/config" CLAUDE_CONFIG_DIR="$R/home/.claude" CODEX_HOME="$R/home/.codex"
export npm_config_cache="$R/npm-cache" npm_config_update_notifier=false npm_config_audit=false npm_config_fund=false
unset GOJO_WORKSPACE GOJO_PROFILE

# npm pack file list (no scripts, offline); the JS below asserts over it.
(cd "$SOURCE" && npm pack --dry-run --json --offline --ignore-scripts > "$R/pack.json" 2> "$R/pack.err") \
  || { echo "not ok - npm pack --dry-run failed" >&2; cat "$R/pack.err" >&2; exit 1; }

node --input-type=module - "$SOURCE" "$R/pack.json" <<'JS'
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const [root, packFile] = process.argv.slice(2);
const OUT = path.join(root, 'mcp', 'console');
const KiB = 1024;
let n = 0;
const failed = [];
function t(name, cond, detail) {
  n += 1;
  if (cond) { console.log(`ok ${n} - ${name}`); return; }
  failed.push(name);
  console.log(`not ok ${n} - ${name}`);
  if (detail !== undefined) console.log(`    ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`.slice(0, 2000));
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const read = (rel) => fs.readFileSync(path.join(root, rel));
const exists = (p) => fs.existsSync(p);

// ── build-info.json ─────────────────────────────────────────────────────────
const infoPath = path.join(OUT, 'build-info.json');
t('mcp/console/build-info.json exists', exists(infoPath));
let info = {};
try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch (e) { t('build-info.json is JSON', false, String(e)); }
t('build-info.json: schema 1, sourceDigest, files, versions',
  info.schema === 1 && /^[0-9a-f]{64}$/.test(info.sourceDigest || '') && info.files && typeof info.files === 'object'
  && info.versions && typeof info.versions === 'object', Object.keys(info));

// ── sourceDigest, recomputed independently ──────────────────────────────────
function sourceFiles() {
  const files = ['ui/build.mjs', 'ui/package.json', 'ui/package-lock.json'];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else files.push(child);
    }
  };
  walk('ui/src');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}
const inputs = sourceFiles();
t('the sourceDigest inputs exist (ui/build.mjs, package.json, package-lock.json, ui/src/**)',
  inputs.every((f) => exists(path.join(root, f))) && inputs.some((f) => f.startsWith('ui/src/')), inputs);
const digest = sha256(inputs.map((f) => `${sha256(read(f))}  ${f}\n`).join(''));
t('bundle is not stale: build-info.json sourceDigest matches ui/ (else run node ui/build.mjs)',
  digest === info.sourceDigest, `recomputed ${digest.slice(0, 16)}, recorded ${String(info.sourceDigest).slice(0, 16)}`);

// ── shipped files against build-info.json ───────────────────────────────────
function listOut(dir = OUT, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listOut(path.join(dir, entry.name), r));
    else out.push(r);
  }
  return out.sort();
}
const shipped = exists(OUT) ? listOut().filter((f) => f !== 'build-info.json') : [];
const listed = Object.keys(info.files || {}).sort();
t('every file in mcp/console/ is listed in build-info.json and nothing listed is missing',
  JSON.stringify(shipped) === JSON.stringify(listed), { shipped, listed });
const mismatched = listed.filter((rel) => {
  const p = path.join(OUT, rel);
  if (!exists(p)) return true;
  const data = fs.readFileSync(p);
  return info.files[rel].sha256 !== sha256(data) || info.files[rel].bytes !== data.length;
});
t('every shipped file matches its sha256 and byte count', mismatched.length === 0, mismatched);
const allJs = listed.filter((f) => /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9]+\.js$/.test(f));
// [name, raw KiB, gzip KiB]: fixed here on purpose, apart from ui/build.mjs
const WORKERS = [['markdown', 90, 30], ['mermaid', 3072, 1100]];
const workers = WORKERS.map(([name]) => allJs.filter((f) => f.startsWith(`assets/${name}-`)));
const js = allJs.filter((f) => !workers.flat().includes(f));
const css = listed.filter((f) => /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9]+\.css$/.test(f));
t('one content-hashed JS and one content-hashed CSS asset', js.length === 1 && css.length === 1, { js, css });
t('THIRD-PARTY-LICENSES.txt ships React\'s MIT notice',
  exists(path.join(OUT, 'THIRD-PARTY-LICENSES.txt'))
  && /react\b[^\n]*MIT/i.test(fs.readFileSync(path.join(OUT, 'THIRD-PARTY-LICENSES.txt'), 'utf8')));
t('one content-hashed file per Docs view worker', workers.every((found) => found.length === 1), allJs);
t('THIRD-PARTY-LICENSES.txt has marked and mermaid', ['marked', 'mermaid'].every((name) =>
  new RegExp(`\\b${name} \\d+\\.\\d+\\.\\d+`).test(fs.readFileSync(path.join(OUT, 'THIRD-PARTY-LICENSES.txt'), 'utf8'))));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'ui', 'package.json'), 'utf8'));
const dev = pkg.devDependencies || {};
t('build-info versions are the exact pinned ui devDependencies',
  ['react', 'react-dom', 'marked', 'mermaid', 'esbuild'].every((k) => info.versions[k] && info.versions[k] === dev[k]), { versions: info.versions, dev });
const lock = JSON.parse(read('ui/package-lock.json').toString('utf8'));
const resolved = Object.values(lock.packages || {}).map((p) => p && p.resolved).filter(Boolean);
t('ui/package-lock.json resolves every package from the public npm registry (CI cannot reach a private mirror)',
  resolved.length > 0 && resolved.every((u) => u.startsWith('https://registry.npmjs.org/')),
  resolved.filter((u) => !u.startsWith('https://registry.npmjs.org/')).slice(0, 5));
t('ui/package.json is private and pins exact versions', pkg.private === true
  && Object.values(dev).every((v) => /^\d+\.\d+\.\d+$/.test(v)), dev);

// ── index.html ──────────────────────────────────────────────────────────────
const html = exists(path.join(OUT, 'index.html')) ? fs.readFileSync(path.join(OUT, 'index.html'), 'utf8') : '';
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
t('index.html has exactly one script tag, an external module from /_console/assets/',
  scripts.length === 1 && scripts[0][2].trim() === ''
  && new RegExp(`\\bsrc="/_console/${js[0]}"`).test(scripts[0][1]) && /\btype="module"/.test(scripts[0][1]),
  scripts.map((m) => m[0].slice(0, 200)));
const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
t('index.html links the hashed stylesheet from /_console/assets/',
  links.some((l) => /rel="stylesheet"/.test(l) && l.includes(`href="/_console/${css[0]}"`)), links);
t('index.html has no inline style', !/<style\b/i.test(html) && !/\sstyle\s*=/i.test(html));
t('index.html has no on*= event handler attribute', !/<[^>]+\son[a-z]+\s*=/i.test(html));
t('index.html has no javascript: URL', !/javascript:/i.test(html));
const urls = [...html.matchAll(/\b(?:src|href|action|content)\s*=\s*"([^"]*)"/gi)].map((m) => m[1]);
t('index.html references no external URL (only /_console/... and data:)',
  !/(?:https?:)?\/\/[a-z0-9]/i.test(html.replace(/<!--[\s\S]*?-->/g, ''))
  && urls.filter((u) => /^(?:[a-z]+:|\/\/)/i.test(u)).every((u) => u.startsWith('data:')), urls);
t('index.html has a root element and a noscript hint', /id="root"/.test(html) && /<noscript>/i.test(html));

// ── JS bundle ───────────────────────────────────────────────────────────────
const jsText = js[0] ? fs.readFileSync(path.join(OUT, js[0]), 'utf8') : '';
const cssText = css[0] ? fs.readFileSync(path.join(OUT, css[0]), 'utf8') : '';
t('the JS bundle has no eval( and no new Function', !/\beval\s*\(/.test(jsText) && !/\bnew\s+Function\b/.test(jsText));
t('no source map or sourceMappingURL in the shipped assets',
  !listed.some((f) => f.endsWith('.map')) && !/sourceMappingURL/.test(jsText) && !/sourceMappingURL/.test(cssText));
t('the bundle carries no build-machine path', ![jsText, cssText, html].some((s) => /\/(?:Users|home)\/[A-Za-z]|[A-Z]:\\\\/.test(s)
  || s.includes(`${root}/ui`) || s.includes(`${root}/node_modules`)));
t('the JS is a production build (no development React)', !/react\.development/.test(jsText)
  && !jsText.includes('process.env.NODE_ENV'));
t('the CSS has no @import and no external URL', !/@import/i.test(cssText) && !/https?:\/\//i.test(cssText));
t('the JS calls only same-origin API paths (no absolute fetch target)',
  !/fetch\(\s*["'`]https?:/.test(jsText));

// ── the Docs view's workers ─────────────────────────────────────────────────
for (const [i, [name, raw, gzip]] of WORKERS.entries()) {
  const file = workers[i][0];
  const data = file ? fs.readFileSync(path.join(OUT, file)) : Buffer.alloc(0);
  const text = data.toString('utf8');
  t(`${name} worker: named in the page's JS, not in index.html (loaded on demand)`, !!file && jsText.includes(`/_console/${file}`) && !html.includes(file));
  t(`${name} worker: no eval(, new Function, importScripts, source map or build-machine path`,
    !!file && !/\beval\s*\(|\bnew\s+Function\b|\bimportScripts\b|sourceMappingURL|\/(?:Users|home)\/[A-Za-z]/.test(text) && !text.includes(`${root}/ui`));
  const gz = zlib.gzipSync(data).length;
  t(`${name} worker <= ${raw} KiB raw and ${gzip} KiB gzipped (${(data.length / KiB).toFixed(1)} / ${(gz / KiB).toFixed(1)} KiB)`, data.length <= raw * KiB && gz <= gzip * KiB);
}

// ── app sources (the bundle itself contains react-dom's own handling of the
//    prop name, so the dangerouslySetInnerHTML rule is enforced on ui/src) ──
const srcFiles = inputs.filter((f) => f.startsWith('ui/src/') && /\.(?:jsx?|mjs|html)$/.test(f));
const offenders = srcFiles.filter((f) => /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\b/
  .test(read(f).toString('utf8')));
t('ui/src never uses dangerouslySetInnerHTML, innerHTML, document.write, eval or new Function', offenders.length === 0, offenders);
const styled = srcFiles.filter((f) => /\bstyle\s*=/.test(read(f).toString('utf8')));
t('ui/src sets no inline style (no style= attribute or JSX prop; CSS lives in styles.css)', styled.length === 0, styled);
t('ui/src/index.html (the template) has no inline script', (() => {
  const p = path.join(root, 'ui/src/index.html');
  if (!exists(p)) return true;
  return [...fs.readFileSync(p, 'utf8').matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].every((m) => m[1].trim() === '');
})());

// ── size budget ─────────────────────────────────────────────────────────────
const jsRaw = Buffer.byteLength(jsText);
const jsGz = zlib.gzipSync(Buffer.from(jsText)).length;
const cssGz = zlib.gzipSync(Buffer.from(cssText)).length;
const total = listOut().filter((f) => !workers.flat().includes(f)).reduce((sum, f) => sum + fs.statSync(path.join(OUT, f)).size, 0);
t(`JS <= 300 KiB raw (${(jsRaw / KiB).toFixed(1)} KiB)`, jsRaw <= 300 * KiB);
t(`JS <= 90 KiB gzipped (${(jsGz / KiB).toFixed(1)} KiB)`, jsGz <= 90 * KiB);
t(`CSS <= 12 KiB gzipped (${(cssGz / KiB).toFixed(1)} KiB)`, cssGz <= 12 * KiB);
t(`mcp/console/ without the workers <= 450 KiB raw (${(total / KiB).toFixed(1)} KiB)`, total <= 450 * KiB);

// ── what npm ships ──────────────────────────────────────────────────────────
let packed = [];
try { packed = JSON.parse(fs.readFileSync(packFile, 'utf8'))[0].files.map((f) => f.path); } catch (e) { t('npm pack --json parses', false, String(e)); }
const wanted = ['mcp/console/index.html', 'mcp/console/build-info.json', 'mcp/console/THIRD-PARTY-LICENSES.txt',
  ...allJs.map((f) => `mcp/console/${f}`), ...css.map((f) => `mcp/console/${f}`)];
t('npm pack ships index.html, build-info.json, the license file and every asset',
  wanted.every((f) => packed.includes(f)), wanted.filter((f) => !packed.includes(f)));
t('npm pack ships nothing from ui/ and no node_modules',
  !packed.some((f) => f.startsWith('ui/') || f.includes('node_modules/')), packed.filter((f) => f.startsWith('ui/') || f.includes('node_modules/')));
t('npm pack ships no fixture or test file of the console',
  !packed.some((f) => /^mcp\/console\/.*(?:fixture|test)/i.test(f)));

if (failed.length) {
  console.error(`FAIL: ${failed.length} of ${n} console-ui checks failed`);
  for (const name of failed) console.error(`  - ${name}`);
  process.exit(1);
}
console.log(`PASS: ${n} console-ui checks`);
JS
