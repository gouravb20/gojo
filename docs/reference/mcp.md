# MCP gateway, bundles and client registration

The local MCP gateway, per-machine connector selection, gateway hardening and MCP Bundles. Client config details are in the [MCP client setup guide](../mcp-clients.md). The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Host MCP management

One gojo installation runs **one** gateway, on `127.0.0.1:3100` by default.
Every MCP is a route on that gateway, not its own process to supervise:
`http://127.0.0.1:3100/<name>` for Claude Code and `/mcp/<name>` for Cursor
and Claude Desktop.

Three things are kept apart:

| | Where | Holds |
|---|---|---|
| **available** | gojo's bundled `mcp-catalog.json`, the environment package's `<environment>/mcp-catalog.json` + `bundles/*.mcpb`, and the workspace's `.gojo/mcp/catalog.json` | every route, its policy, hooks and pinned MCP Bundles |
| **needed** | the workspace: `domain.json` → `mcp.servers`, optionally narrowed per machine by `domain.local.json` | the route names this workspace needs to work, nothing else |
| **configured** | this machine: `~/.gojo.json` (0600), `.mcp.json` | credentials and client entries |

All three catalogs are loaded in that precedence order. A unique route keeps
its name. On a collision, the higher-precedence definition keeps the plain
name; the other definition is exposed as `<source>-<name>` (the workspace
source is its directory name), with a numeric suffix if that name is also
taken. `gojo mcps` reports the mapping. No route is silently discarded and no
“latest” version is guessed. Names stay one path segment, so existing client
allowlists and tool-name rules continue to work.

The engine (`mcp/engine.py`, stdlib Python) ships with gojo and owns no
routes. Runtime state (pidfile, log, unpacked bundles) lives in gojo's
state dir (`~/.local/share/gojo/mcp/`), never in the workspace, so
`gojo mcp down` works even after the workspace is gone. Route credentials
travel only in the launch environment (`--no-env-file`). No resolved route or upstream
credential is ever written into the environment, the workspace or a client
config. (The exception is the gateway Bearer token: client auth is on by
default, and user-level Cursor/Desktop client entries then carry it in a 0600
file. Claude Code's `.mcp.json` runs a helper command that reads the token
file when it connects, and Codex entries name an environment variable. See
Tokens below.)

**One combined manifest.** `gojo mcp manifest` prints every route the gateway
serves as a single JSON document — name, kind, url/command, the **names** of
the variables it needs, whether it is enabled on this machine and whether it is
configured. `--all` covers the whole catalog instead of the selected routes,
`--out FILE` writes it instead of printing. It is a description built from the
catalogs, not a probe: it works with the gateway stopped and never starts one.
The same document is written to `<state>/mcp/manifest.json` whenever clients
are registered (every `gojo sync`, `gojo setup`, `gojo mcp up` and
`gojo mcp clients`), so other tooling — `gojo init-profile` included — can
detect the MCP servers from one file. Credential values are redacted
throughout: URL userinfo and query tokens, argv credential flags, `KEY=VALUE`
entries and every value in the local credential store are kept out of it.

While the gateway runs it serves that same file at
`http://127.0.0.1:3100/manifest.json` (or your `GOJO_MCP_PORT`; alias
`/.well-known/gojo-mcp-manifest.json`) — read from disk on each request, never
rebuilt by the gateway, so it carries nothing the file does not. Access
follows the gateway's client auth: with the default (token required for the
routes) it is required for the manifest too. With the gateway stopped, use
`gojo mcp manifest` or the file itself; `gojo mcp status` prints both.

**Artifacts on the same gateway.** When the workspace has an `artifacts/` folder
(the clone of the `artifacts.repo` submodule, or a local folder), `gojo mcp up`
starts the gateway with `--artifacts <folder>` and the gateway serves it
read-only under `http://127.0.0.1:3100/artifacts/` (your `GOJO_MCP_PORT`), on the
same port and behind the same token as the MCP routes. Every teammate who clones
the artifacts repository sees the same files on their own gateway; `gojo sync`
(and the background refresh of main clones) keeps the clone current, so sharing
goes through the repository, not through a network listener. The gateway still
binds loopback only.

- `gojo artifacts url` prints the address; `gojo artifacts open` opens it in your
  browser, signed in with the gateway token. The token is sent once in
  `?token=`, answered with a redirect to the clean URL and an `HttpOnly`,
  `SameSite=Strict` cookie scoped to `/artifacts` (8 hours); it is never printed
  and never written to the request log. A script sends `Authorization: Bearer
  <token>` instead. The cookie opens nothing but `/artifacts`: the MCP routes and
  `/manifest.json` still need the Bearer header.
- A directory shows a listing (or its `index.html`); files get their content
  type with `nosniff`. HTML and SVG are served with `Content-Security-Policy:
  sandbox`, so a page runs in an opaque origin and cannot read the cookie or call
  the gateway.
- Nothing is served that git would not share by name: dotfiles (including
  `.git`), symlinks (to a file or a folder, anywhere on the path), `..` and
  encoded variants, anything outside the folder, and files over 100 MiB
  (`GOJO_ARTIFACTS_MAX_BYTES`). The folder is opened without following links.
- `Origin` headers and a non-loopback `Host` are refused as for the routes. An
  MCP route named `artifacts` conflicts with the mount and is refused at start.
- `gojo mcp status` shows the mount; a gateway started before this feature needs
  `gojo mcp restart` to serve it.

**Moving a server into the environment.** The gateway belongs to the user and
the environment, not to one workspace. An MCP server you set up by hand in a
client can join it: `gojo mcp move` lists the servers configured directly in
your user-scope clients (`--from workspace` lists this workspace's own client
configs instead), and `gojo mcp move <name...>` moves them. The route is
written into the active environment's `mcp-catalog.json` with every
credential — env values, an Authorization or other header, URL userinfo,
token query parameters, credential argv flags — replaced by a `${VAR}`
reference whose value goes to `~/.gojo.json`. It is enabled for you on this
machine (`domain.local.json`; `gojo add-mcp <name>` shares it with the team
through `domain.json`), and the hand-made client entries are removed after a
timestamped backup of each file — asked on a terminal, `-y` accepts, never
done without a terminal — so the gateway's route takes over the name. A
bundled or Git-pinned environment is read-only: copy it into the workspace
first (`gojo profile create <name> --from <env> --in-domain`).

```bash
gojo mcps                      # every MCP: kind, needed?, bundle, configured/unavailable
gojo mcps needed|configured|missing|available
gojo add-mcp <name>            # mark it needed (domain.json), store credentials, register clients, start, verify
gojo doctor                    # fails when a needed MCP is missing, unconfigured or unavailable here
gojo mcp up|down|restart|status
gojo mcp clients                # configure Claude Code, Claude Desktop, Cursor and Codex without starting
gojo mcp check [name...]       # real initialize handshakes
gojo mcp logs [-f]
gojo mcp import --from <gateway.env> [--overwrite]
gojo env                       # credential NAMES only
gojo run <command>             # inject stored credentials into a child
```

Interactive `gojo clone`, `gojo new`, `gojo init`, `gojo setup` and
`gojo mcp use` offer to fill the selected routes' missing credentials right
after you choose them: one hidden prompt per variable, blank to skip. Values
are stored in `~/.gojo.json` (mode 0600) and never echoed or written to
`domain.json`. Routes still unconfigured afterwards can be left out of the
workspace for now (a question, default keep), which only edits this machine's
selection. Non-interactive runs keep the `gojo add-mcp <name>` hints.

See the [MCP client setup guide](../mcp-clients.md) for config paths,
existing entry handling, and managed Desktop restrictions.

To register a route without any prompt, put its credentials in the environment
and add `--no-start`:

    CORALOGIX_QA_AUTHORIZATION=... gojo add-mcp coralogix-qa --no-start

The variable name is exactly the route's required credential name — the names
`gojo env` lists. A missing value still fails with `<NAME> is required; set it
in the environment or run interactively`. Supplied values go directly into the
mode-0600 credential store (`~/.gojo.json` by default) and are never echoed,
logged, or written to `domain.json` or a client config; do not paste real
tokens into scripts, shell history or documentation.

`gojo mcp up` restarts the gateway when the catalog, hooks, pinned bundles or
the engine build differ from what is running. `mcp down` only stops a process
that identifies as the gojo engine; it refuses any other listener on the port.
`mcp check` stops after the initialize response and does not delete reusable
gateway sessions. `gojo mcp clients` takes no arguments —
`gojo mcp clients status` is rejected with a pointer at `gojo mcp status`,
the read-only check.

### Per-machine connector selection

The shared `domain.json` list is the team's default; each machine can enable a
subset without editing shared files:

```bash
gojo mcp use                 # interactive: names, all, declared or none
gojo mcp use --all           # every route from every loaded catalog
gojo mcp use --declared      # the shared declared set
gojo mcp use --none          # no connectors on this machine
gojo mcp use --reset         # drop the local override, back to shared
```

The choice is stored as `mcp.servers` in `domain.local.json` (always ignored)
and replaces the shared list for this machine only: client registration,
gateway routes, doctor and credential checks all follow it. Missing
credentials are reported with `gojo add-mcp <name>` suggestions. Narrowing the
selection does **not** remove previously registered client entries. Interactive
`gojo clone` (or `gojo init` on a workspace that declares MCP routes) asks which connectors to
enable on this machine (default: all) before the first sync; non-interactive
flows keep the shared selection. `gojo new` never prompts: its scaffold
declares no routes.

### Gateway hardening

- **Loopback by default.** The gateway rejects non-loopback `Host` headers and
  any `Origin` header (DNS-rebinding defense). Request bodies are capped at
  4 MiB. A non-loopback `GOJO_MCP_HOST` requires `GOJO_MCP_ALLOW_REMOTE=1` and
  forces Bearer authentication.
- **Tokens.** Shutdown requires a per-install Bearer token from
  `<state>/gateway/token` (mode 0600). Client authentication is on by default:
  the gateway requires the same Bearer token from clients on every route
  request. `GOJO_MCP_REQUIRE_TOKEN=0` (or `false`, `no`) turns it off for a
  loopback gateway; a non-loopback gateway always requires it. Any other value
  than `1`, `true`, `yes`, `0`, `false` or `no` is an error. Registration
  writes the token only where the client needs it:
  - Claude Code (`.mcp.json`): a `headersHelper` command that runs gojo's
    internal `mcp token` command with `--header-json`, `--token-file` and the absolute path of the token file when
    the client connects. The file never holds the token.
  - Cursor and Claude Desktop: a literal `Authorization` header (Cursor) or
    `mcp-remote` argument (Desktop) in the user-level file, which is set to
    mode 0600.
  - Codex: `bearer_token_env_var = "GOJO_MCP_GATEWAY_TOKEN"`; you export the
    variable yourself.

  `gojo mcp status` prints `auth: client Bearer token required` (or OFF with
  the reason), and `gojo doctor` shows the same row, warns when auth is off or
  forced on over an opt-out, and warns about `.mcp.json` entries that carry
  neither a helper nor a token. To rotate the token, delete the token file and
  run `gojo mcp restart`, then run `gojo mcp clients` so the Cursor and
  Desktop entries are rewritten. The agent guard denies file tools and Bash
  commands that name the token file, and denies running the internal `mcp token` command.
- **Scoped sessions and routes.** MCP sessions are route-scoped; a session id
  presented to a different route is rejected. `engine.py --routes R1 R2`
  serves only the named routes.
- **Credentials.** Child servers get a scrubbed, allowlisted environment
  (locale, `PATH`, `HOME`, and the route's declared credentials only).
  `--no-env-file` disables dotenv credential loading entirely.
- **Processes.** Stdio prewarm is off by default (`GOJO_MCP_PREWARM=1` opts
  in). A bundle that is missing, corrupt, or fails its SHA-256 pin disables
  only its own route (HTTP 503 with the reason); every other route keeps
  serving, and an unpinned mcpb route is refused at load. `mcp-remote` is
  pinned to an exact version.
- **State files.** Logs are redacted, mode 0600, and rotated at 5 MiB (one
  backup). `gojo mcp down` performs a token-authenticated graceful shutdown
  (Bearer token read no-follow from the 0600 `<state>/gateway/token`, sent to
  `/__shutdown`), then validates the JSON pidfile `{pid, started, token}`
  itself with a timing-safe token match before any verified-listener/SIGTERM
  fallback. Pre-0.7 bare-integer pidfiles are not trusted, so a recycled or
  foreign process is never stopped.

### MCP Bundles (`.mcpb`)

Local stdio servers ship as [MCP Bundles](https://github.com/modelcontextprotocol/mcpb)
inside the environment package: a zip with `manifest.json` plus the server and
its dependencies, packed with the official CLI (`npx @anthropic-ai/mcpb pack`).
Maintainers add them to the environment; workspaces then pick them with
`gojo add-mcp`.

```bash
gojo mcp bundle build ./mongodb-src --out ./bundles
gojo mcp bundle inspect ./mongodb.mcpb
gojo mcp bundle add ./mongodb.mcpb --name mongo-qa [--set key=value]... [--replace]
gojo mcp bundle list
gojo mcp bundle remove ROUTE
```

`bundle build SOURCE_DIR [--out DIR]` packs an unpacked bundle (a directory with
`manifest.json` at its root plus the server files, `node_modules` included when
the bundle ships them) into `DIR/<name>-<version>-<sha8>.mcpb` (default: the
current directory) and prints the `mcpb` / `sha256` pair to pin in
`mcp-catalog.json`. The archive is written the same way every time: entries in
byte order, a fixed timestamp, permissions normalized to 0644 (0755 for an
executable), `.git` and `.DS_Store` left out, symlinks refused. Rebuilding
unchanged content on the same Node gives the same bytes, and a changed file gives a
new hash and file name (the old file stays for routes that still pin it). The
engine reads the result back before the command succeeds, so a manifest it
would refuse at load time is refused here and no file is kept. The compressed
bytes depend on the zlib of the Node that ran the build, so always pin the hash
of the file you built and committed, not of a rebuild on another machine.

**Editing bundles as a team.** Keep the bundle sources and the built `.mcpb`
files in their own Git repository, declare it as a repository of the workspace
(`gojo repo add <url>`) and change it like any other: `gojo start <work-item>
--repos <group>/mcp-bundles`, edit and `gojo mcp bundle build` in the worktree,
`gojo finish`. Point `mcp.bundleSources` at the same repository with a `commit`
pin (below) so teammates fetch exactly the reviewed bundles, read-only, from
gojo's cache; after the merge, bump that commit and the route's `sha256` with
`gojo sync --update-lock`. A Git submodule is not needed for delivery and
would add a second pin that can disagree with the first.

`bundle add`:

1. validates the archive (no absolute/`..` paths, no symlinks, size cap) and
   the manifest (`server.type` node/python/binary/uv);
2. stores it once per build as `<environment>/bundles/<name>-<version>-<sha8>.mcpb`
   (routes built from the same bundle share the file; a file is deleted when
   its last route goes) and pins its `sha256` in `mcp-catalog.json`; a file that
   no longer matches is refused;
3. maps `user_config`: sensitive and required-without-default keys become
   `${ROUTE_KEY}` references resolved from `~/.gojo.json`; `--set key=value`
   pins a non-sensitive shared value; everything else uses the manifest default;
4. `--replace` turns an existing stdio route into the bundle: its `env` values
   become `user_config` (keys are the lower-cased env var names, so credential
   names stay the same), its `allow_tools`/`tool_defaults`/`auto_init` are kept;
5. never changes what a workspace needs. If the current workspace already needs
   the route and the gateway runs, the gateway restarts with the new build.

```json
{"servers": {"mongo-central-prod-readonly": {
  "mcpb": "./bundles/mongodb-3.2.2-a8643c88.mcpb",
  "sha256": "…",
  "user_config": {"mdb_mcp_connection_string": "${MONGO_CENTRAL_PROD_READONLY_MDB_MCP_CONNECTION_STRING}",
                  "mdb_mcp_read_only": "true"},
  "requiredEnv": ["MONGO_CENTRAL_PROD_READONLY_MDB_MCP_CONNECTION_STRING"],
  "allow_tools": ["find", "count", "aggregate"]
}}}
```

### Git-backed bundle repositories

Bundles can also live in a separate Git repository instead of inside the
environment. Declare sources in the environment's `gojo.json`:

```json
{
  "bundleSources": [
    {"repository": "git@example.com:team/mcp-bundles.git", "ref": "main", "path": "bundles"}
  ]
}
```

or in a workspace's `domain.json` under `mcp`:

```json
{
  "mcp": {
    "enabled": true,
    "servers": ["mongo-qa"],
    "bundleSources": [
      {"repository": "git@example.com:team/mcp-bundles.git", "commit": "<40-char-sha>", "path": "."}
    ]
  }
}
```

`path` is either a directory (scanned recursively for `.mcpb` files) or one
exact bundle file such as `bundles/atlassian-0.24.8-33751bc6.mcpb`. Declare
several sources to combine a public collection with a private one.

Source repositories are restricted to `https://` (no embedded credentials),
`ssh://` or scp-like `git@host:…` (no password), and local absolute paths or
`file://` URLs (localhost only, with a trusted-input warning). `ext::` and
other remote-helper transports, leading-dash values, and credential query
parameters are rejected. `ref` must not start with `-`, `commit` must be a
full 40-character SHA, and `path` must stay inside the repository.

Run `gojo mcp bundle sync`; `gojo new` and `gojo setup` also synchronize
 declared sources. `--no-mcp` skips bundle sources entirely — no clone, no
 fetch, no SSH probe of the bundle hosts. Without the flag, `new` and
 `setup` fetch the sources non-interactively (no password or host-key
 prompts; each Git call is bounded to two minutes), and a source that cannot
 be reached only prints a `warning:` naming it — the command still finishes,
 the workspace stays usable, and `gojo mcp bundle sync` is the retry (that
 command tries every source, keeps one `fatal:` line per failed source, and
 exits 1 at the end when any failed). `gojo doctor` warns once about
 declared sources that have never synced, also when `--no-mcp` was used
 deliberately. The repository is cloned/fetched in gojo's state dir, its
`path` is searched recursively for `.mcpb` files, and each file is materialized
by content hash under `~/.local/share/gojo/bundle-files/`. Nothing is written
back into a workspace, home, bundled or Git-backed environment. The engine
searches the environment's own `bundles/` first, then this cache. A `ref`
tracks updates; a full `commit` pins the source. Old versions are never pruned
by sync because `mcp-catalog.json` may still pin their SHA-256. Changing a
route's version remains an explicit catalog update.

The engine unpacks each bundle once into `~/.local/share/gojo/mcp/bundles/<sha256>/`
and launches `server.mcp_config` with `platform_overrides`, `${__dirname}`,
`${HOME}`, `${DESKTOP}`, `${DOCUMENTS}`, `${DOWNLOADS}`, `${/}`,
`${pathSeparator}` and `${user_config.KEY}` (a `multiple` value expands into
separate arguments; an argument or env var whose optional value is unset is
left out). `compatibility.runtimes.node` (e.g. `">=24 <25"` for a native addon
built for one Node ABI) picks a matching Node from `GOJO_MCP_NODE`, `PATH`,
Homebrew `node@N`, nvm, volta, fnm, asdf or mise; `compatibility.runtimes.python`
does the same for Python. Route policies apply as for
any stdio route. A bundle whose platform, runtime or command is missing here,
or whose required value has no credential, is *unavailable* (HTTP 503 with the
reason) while every other route keeps serving. A pinned bundle that is
corrupt, unreadable, or whose content no longer matches its catalog SHA-256
fails loudly — the route is refused with the reason, never silently served
from a different artifact.

Bundles run with your full user privileges; MCPB has no sandbox. Add only
bundles you trust. They are part of the environment's tree hash in
`domain.lock.json`, so a bundle change shows up as lock drift until
`gojo sync --update-lock`. `*.mcpb` is tracked with Git LFS (`.gitattributes`).

An environment can ship bundles for its own routes (see `profiles/<name>/bundles/`);
build sources usually sit next to them (e.g. `bundle-src/<name>/manifest.json` plus
the list of files to stage).
