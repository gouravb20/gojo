# Console UI: sources, bundle and checks

The [gateway console](../reference/console.md) is a small React application.
Its sources live in `ui/` and are not shipped. The built bundle lives in
`mcp/console/`, is committed, and ships in the npm package (`files` in the
root `package.json`). This page is for whoever changes the page.

## Why the bundle is committed

The root package has no dependencies and no lifecycle scripts, and it must
keep it that way: `tests/release-version.test.sh` packs with
`npm pack --ignore-scripts`, and the Homebrew formula installs from the tag
tarball without devDependencies. So nothing builds the console at install
time. Never add `prepare`, `prepack`, `postinstall` or any other lifecycle
script to the root `package.json`.

## Layout

| Path | What |
|---|---|
| `ui/package.json`, `ui/package-lock.json` | private package; `devDependencies` pinned to exact versions (`esbuild`, `react`, `react-dom`) |
| `ui/.npmrc` | `registry=https://registry.npmjs.org/` |
| `ui/src/` | plain JSX and one CSS file; a hash router; no TypeScript, router or UI library |
| `ui/build.mjs` | the build (esbuild API) |
| `ui/test/run.mjs`, `ui/test/tests.jsx`, `ui/test/fixtures/*.json` | render tests against API fixtures, no browser |
| `ui/dev-server.mjs` | local preview with the fixtures as the API (Node standard library only) |
| `mcp/console/` | generated: `index.html`, `assets/main-<hash>.js`, `assets/main-<hash>.css`, `THIRD-PARTY-LICENSES.txt`, `build-info.json` |

`.gitattributes` marks `mcp/console/**` as `-text` (no line-ending conversion,
the hashes are byte for byte) and `ui/**` as `eol=lf` (the source digest reads
the bytes). `ui/node_modules/` is Git-ignored.

## Change the page

```bash
npm ci --prefix ui            # once, and after a lockfile change
# edit ui/src/...
node ui/build.mjs             # rewrite mcp/console/
node ui/test/run.mjs          # render tests and source rules
bash tests/console-ui.test.sh # what the offline suite checks
```

Commit `ui/src/` and `mcp/console/` together. A source change without a
rebuild fails `tests/console-ui.test.sh` ("stale bundle").

`node ui/build.mjs --check` rebuilds in memory and fails when any file in
`mcp/console/` differs, is missing or is extra. The CI job `console-ui`
(Ubuntu, Node 20) runs `npm ci --prefix ui`, `node ui/build.mjs --check` and
`node ui/test/run.mjs`; it proves the committed bundle is what the sources and
the lockfile produce.

To preview without a gateway:

```bash
node ui/build.mjs && node ui/dev-server.mjs [--port N] [--signed-out] [--latency MS]
```

It binds `127.0.0.1` (an ephemeral port by default), serves the built bundle,
answers the API from `ui/test/fixtures/` with the gateway's CSP, Host, Origin
and write-token rules, and keeps changes in memory. Open `/_console/login` (any
code) to sign in again after a logout: like the gateway, it answers a "Signed
in" page that hands the tab a new write token in `/#csrf=`.

## The registry pin

`ui/package-lock.json` is committed to a public repository and used by CI, so
every package must come from the public registry. `ui/.npmrc` points the `ui/`
folder there, and `ui/build.mjs` refuses to build when any `resolved` URL in
the lockfile is elsewhere ("reinstall with the registry from ui/.npmrc"). If
your machine uses a private mirror, check that `npm ci --prefix ui` and any
`npm install` in `ui/` used the public registry before you commit the
lockfile.

The build also refuses when an installed version differs from the exact pin
in `ui/package.json` (run `npm ci --prefix ui`).

## Upgrading React or esbuild

1. Change the exact version in `ui/package.json`.
2. `npm install --prefix ui`, then check the lockfile's `resolved` URLs.
3. `node ui/build.mjs`, then `node ui/test/run.mjs` and
   `bash tests/console-ui.test.sh`.
4. Commit `ui/package.json`, `ui/package-lock.json` and `mcp/console/`.

`build-info.json` records the versions, and `THIRD-PARTY-LICENSES.txt` is
regenerated from the `LICENSE` file of every npm package that ends up in the
bundle (the build fails if one has none).

## What the build guarantees

- **Reproducible output.** Minified ESM for `es2020`, `NODE_ENV` production,
  content-hashed names, no source maps, no legal comments, no timestamps. The
  build fails if a file contains what looks like an absolute build path.
- **Absolute asset URLs.** `index.html` references
  `/_console/assets/<file>`: the page is also served at `/mcp`, where a
  relative URL would point at an MCP route. The template `ui/src/index.html`
  holds `{{CSS}}` and `{{JS}}` exactly once each and no inline code.
- **Size budgets.** The build fails above them, and `tests/console-ui.test.sh`
  checks them again:

  | What | Budget |
  |---|---|
  | JS | 300 KiB raw, 90 KiB gzip |
  | CSS | 12 KiB gzip |
  | All of `mcp/console/` | 450 KiB raw |

- **`build-info.json`.** `{schema: 1, sourceDigest, files, versions}`.
  `files` maps every shipped file except `build-info.json` itself (paths
  relative to `mcp/console/`) to `{sha256, bytes}`. `versions` is
  `{esbuild, react, react-dom}`.
- **`sourceDigest`.** The inputs are `ui/build.mjs`, `ui/package.json`,
  `ui/package-lock.json` and every regular file under `ui/src/` (names that
  start with `.` skipped), as repo-relative POSIX paths sorted bytewise. Each
  gives one line `<sha256 hex>  <path>\n`, exactly what `sha256sum <path>`
  prints; the digest is the SHA-256 hex of those lines joined.
  `tests/console-ui.test.sh` recomputes it independently, without
  devDependencies.

## Source rules

`node ui/test/run.mjs` fails when `ui/src/` contains
`dangerouslySetInnerHTML`, `innerHTML`, `eval(`, `new Function`, a `style={...}`
prop, an inline `on...="` handler or an external `http(s)` URL; any React
warning during a render test also fails it. `tests/console-ui.test.sh` checks
the sources for `dangerouslySetInnerHTML`, `innerHTML` and `eval`, and the
bundled JS for `eval(` and `new Function` only, because React's own bundle
contains `dangerouslySetInnerHTML` and `innerHTML`. It also checks that `index.html` has no inline script or style,
no `on...=` attribute and no external URL. The gateway's CSP allows scripts
and styles from its own origin only.

## What the gateway does with the bundle

`gojo mcp up` (and `gojo artifacts up`) start the engine with
`--console-dir <gojo>/mcp/console`. At start the engine reads
`build-info.json`, checks the size and SHA-256 of every listed file, and keeps
`index.html` and the files under `assets/` in memory. Any mismatch, a missing
file or a symbolic link turns the console off; the gateway log says
`console disabled: console bundle ... not loaded: ...` and the MCP routes keep
serving. `THIRD-PARTY-LICENSES.txt` is listed and checked but not served. A
gojo upgrade that replaces the files on disk does not affect a running
gateway; `gojo mcp restart` loads the new bundle.
