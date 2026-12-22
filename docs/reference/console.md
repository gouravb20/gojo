# Gateway console

The gateway console is a local web page served by the MCP gateway on its own
port. It shows the workspaces and environments on this machine, each
workspace's MCP servers per client, and doctor results. It changes client
configuration and runs a limited `gojo sync`; installs, credentials and the
route selection stay in the terminal. The gateway itself is described in
[MCP](mcp.md); every reference page is listed in the [index](index.md).

## Open it

```bash
gojo mcp up            # or: gojo artifacts up (artifacts and the console, no MCP routes)
gojo console open      # signs this browser in and opens http://127.0.0.1:3100/
gojo console url       # prints the address and whether the gateway runs
```

`gojo console` without a subcommand is `gojo console open`. It needs a running
gateway that serves the console, then:

1. asks the gateway for a one-time sign-in code (`POST /__control/console-login`
   with the gateway Bearer token);
2. opens `http://127.0.0.1:<port>/_console/login?code=<code>` in the browser
   with the system's opener;
3. prints the clean address, `opened http://127.0.0.1:<port>/`.

The code works once, for 60 seconds. The gateway trades it for a session
cookie and answers a short "Signed in" page with no script, which moves the
browser on to `/` by itself (a meta refresh; a link is there too). Neither
the code nor the token is printed. When no browser can be opened (no desktop
session), the command exits 1 and still prints no link: run it in a desktop
session on the same machine.

The "Signed in" page hands this tab the session's write token in the address
fragment, `/#csrf=<token>`. A fragment is never sent to a server. Before the
console shows anything, it moves the token into this tab's session storage
and removes it from the address bar and the history. The gateway never
serves the token again: `GET /_console/api/v1/session` does not return it.

A session lasts 8 hours, or 30 minutes without a request. **Log out** in the
page ends it; `gojo mcp restart` (or `gojo mcp down`) ends every session.

### Read-only tabs

Only the tab that `gojo console open` opened can make changes. A tab you open
yourself (a new tab, a bookmark, a copied address) has no write token and is
read-only from the start. An older tab after a newer sign-in in the same
browser still holds its old token, but the cookie now names the newer
session: the tab turns read-only the first time the gateway refuses its token
(that change is not made). A read-only tab still shows every page. It shows a banner
("Read-only. ... Run `gojo console open` to make changes.") and disables every
control that writes, **Log out** included. It never fetches or retries a
token by itself. To make changes, run `gojo console open` again.

### Artifacts sign-in

`gojo artifacts open` signs in the same way, with a code for the artifacts
(`{"dest": "artifacts"}`), and the "Signed in" page moves on to `/artifacts/`.
That session gets no write token, so it can read the artifacts and (while the
console is on) the console's pages, but never make a change. Artifacts sign-in needs only client
auth on and a loopback bind: it also works while the console is turned off or
its files failed verification. The gateway token never goes into a URL or a
browser cookie. See [Artifacts on the same gateway](mcp.md) for the rest.

The console is served only when all of these hold:

- client auth is on (the default; it is off with `GOJO_MCP_REQUIRE_TOKEN=0`);
- the gateway listens on loopback (`GOJO_MCP_HOST` is `127.0.0.1`, `::1` or
  `localhost`);
- the console was not turned off (`GOJO_MCP_CONSOLE=0` in the environment of
  `gojo mcp up`, or the engine's `--no-console`; `gojo mcp restart` applies a
  change);
- the console files shipped with gojo (`mcp/console/`) match their recorded
  SHA-256 hashes when the gateway starts.

`gojo mcp status` has a `console:` line; when the console is off,
`gojo mcp logs` names the reason. Browser sign-in itself (`/_console/login`)
and artifacts sessions need only the first two.

## Pages

The page is one application served at `/` and at `/mcp`. Deeper views use
`#` addresses, so the gateway serves no other page path.

| Page | Address | Shows | Actions |
|---|---|---|---|
| Overview | `/#/` | gateway (port, routes, auth, unavailable routes), artifacts mount, registered workspaces (default and serving), environments | links; commands to run |
| Workspace | `/#/workspaces/<name>` | setup, lock, repositories (cloned, dirty, drift), active tasks, MCP servers by client (enabled and registered), last doctor result | client switches, **Sync clients**, **Run doctor**, **Refresh** |
| MCP servers | `/mcp` or `/#/mcp` | every route the gateway serves or cannot serve here: kind, state, tool count, needed variable names, `/mcp/<name>` address and the deprecated alias | client switches for the serving workspace |
| Environments | `/#/profiles` | environments (bundled, home, workspace, Git) and the workspaces that use them | the command to switch |

## What the console can change

| Action | Runs | Writes |
|---|---|---|
| Client switch (one server, one client) | `gojo mcp enable <server> --client <id>` or `gojo mcp disable <server> --client <id>` | `domain.local.json` `mcp.clients`, then that client's config file |
| Sync clients | `gojo mcp clients` | the four client config files |
| Run doctor | `gojo doctor --json --offline` | nothing |
| Refresh | `gojo sync --no-plugins --no-mcp --no-agents`, then `gojo mcp clients` (skipped when the sync failed), then `gojo doctor --json --offline` | what `gojo sync` writes, minus the skipped parts |

Each action runs `gojo` as a child process of the gateway for one workspace,
named from the workspace registry; a request never carries a path. Stdin is
closed, so a prompt fails instead of waiting, and the trust gate fails closed:
a workspace with an unreviewed change fails Refresh until you run `gojo sync`
(or `gojo trust`) in a terminal. Git runs with `GIT_TERMINAL_PROMPT=0`.

Refresh is more than configuration. Its sync step can clone missing
repositories, fetch and fast-forward followed main clones and update
submodules, using your SSH agent and Git credentials. It never passes `--update-lock`, `--trust`,
`-y` or an install flag, and with `--no-mcp` it never restarts the gateway that
serves the page.

The console never installs anything, asks for or stores a credential, changes
the route selection (`gojo mcp use`), switches an environment, starts, stops or
restarts the gateway, or touches the token. Where one of those is needed, the
page shows the command to run in a terminal (`gojo add-mcp <name>`,
`gojo mcp use ...` followed by `gojo mcp restart`, `gojo profile use <name>`,
`gojo setup`, `gojo sync`).

The child processes get the environment `gojo mcp up` (or
`gojo artifacts up`) had when it started the gateway, reduced to an allowlist
of non-secret variables: `PATH`, `HOME`, the user and locale, temporary and
XDG directories, the Windows system and profile variables, proxy and CA
settings, the SSH agent socket, `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`,
`GOJO_STATE_DIR`, `GOJO_CONFIG_HOME`, `GOJO_SECRETS_FILE` (a path),
`GOJO_WORKSPACE_HOME`, `GOJO_MCP_PORT`, `GOJO_MCP_GATEWAY`, `GOJO_MCP_HOST`,
`GOJO_MCP_TOKEN_FILE`, `GOJO_MCP_REQUIRE_TOKEN`, `GOJO_MCP_CLAUDE_CODE_URLS`,
`GOJO_MCP_SYNC_CLIENTS`, `GOJO_MCP_PACKAGES`, `CLAUDE_CONFIG_DIR` and
`CODEX_HOME`. They never get the
gateway's own environment, which holds route credentials, and a value equal to
a stored credential is dropped whatever its name. After you change one of
these settings, run `gojo mcp restart` so the console uses it.

How to run gojo travels in a file, not on a command line. At every gateway
start, gojo writes `<state>/gateway/console-bridge.json` (owner-only, mode
0600, written to a temporary file and then renamed): the Node and gojo paths,
that environment, the API version, the state directory (the child processes
run there) and the gojo version. It starts the engine with
`--console-bridge-file <absolute path>`. Other local users can read a
process's command line (`ps`), and a proxy setting can hold a user name and
password. The engine refuses the file when it is a symbolic link or not a
regular file, not owned by you, open to group or others in any way, over 64
KiB, or not UTF-8. The console then answers `bridge_unavailable`, the log
names the problem (never the contents), and `gojo mcp restart` writes the file
again. The engine's `--console-bridge-json` takes the same object inline for
tests only; gojo never passes it, and an engine without the file option runs
without the console's actions.

**One change at a time.** Client switches, **Sync clients** and **Refresh**
share one lock across all workspaces. A client switch or sync waits up to 10
seconds for a running change, then answers `409 busy` ("another change (a
refresh or a client sync) is running; try again when it finishes"). Only one
Refresh is queued or running at a time, for any workspace; a second gets
`409 busy`. A queued Refresh waits up to 60 seconds for a running client
change; after that its job fails with the same message. Reading (overview,
workspace pages, **Run doctor**) uses two separate slots and never waits for a
change.

`gojo mcp down` and `gojo mcp restart` stop every running child process with
the processes it started, so a Refresh never outlives the gateway; no new one
starts once the gateway is stopping. Known limit: the child (`gojo console
api`) stops the commands it started (`gojo sync`, Git) when it gets SIGTERM,
which the gateway always sends first. If something kills that child with
SIGKILL without a SIGTERM first (for example `kill -9`, or the system running
out of memory), those commands keep running until they finish.

Cursor, Claude Desktop and Codex are shared by every workspace on the machine:
a switch for one workspace rewrites that client's file from that workspace's
choices, and the last workspace to sync a shared client wins. Claude Code
entries live in each workspace's `.mcp.json`.

## Addresses

One port, one token. Every path checks that `Host` is a loopback name with the
gateway's port.

| Method and path | Access | Answer |
|---|---|---|
| `GET /` | Bearer, or a browser session | Bearer: health JSON. Session: the console page for a browser (`Accept: text/html`), otherwise health JSON. Neither: `401`, as a short sign-in page (no script) for a browser |
| `GET /mcp`, `GET /mcp/` | Bearer, or a browser session | the same, with the catalog JSON (below) instead of health |
| `GET/POST/DELETE /mcp/<name>` | Bearer | the MCP route |
| `GET/POST/DELETE /<name>` | Bearer | deprecated alias of `/mcp/<name>` with `Deprecation: true` and `Link: <http://127.0.0.1:<port>/mcp/<name>>; rel="successor-version"`; none for the names `mcp`, `artifacts`, `manifest.json` |
| `GET /manifest.json`, `GET /.well-known/gojo-mcp-manifest.json` | Bearer | the MCP manifest |
| `GET /artifacts/...` | Bearer, or a browser session (console or artifacts sign-in) | the artifacts folder, while it is mounted; every answer is sandboxed (see [Response headers](#response-headers)) |
| `POST /__shutdown` | Bearer only, also with client auth off | stops the gateway |
| `POST /__control/artifacts` | Bearer only, also with client auth off | body `{"enabled": true, "dir": "<absolute path>"}` or `{"enabled": false}`; answers `{"artifacts": "/artifacts"}` or `{"artifacts": null}` |
| `POST /__control/console-login` | Bearer only, also with client auth off | body `{}` (the console) or `{"dest": "console"}` or `{"dest": "artifacts"}`; answers `{"code": "<one-time code>", "expires_in": 60, "dest", "path": "/_console/login?code=<code>"}` |
| `GET /_console/login?code=<code>` | the one-time code; refused for a cross-site or same-site request | `200`, the "Signed in" page with the session cookie; it moves on to `/#csrf=<write token>` (console) or `/artifacts/` (artifacts) |
| `GET /_console/assets/<file>` | none (static files, no data) | one file of the verified bundle, looked up by exact name in memory |
| `GET`, `POST /_console/api/v1/...` | browser session; writes also need the write token and headers | the console API (below) |

With client auth off (`GOJO_MCP_REQUIRE_TOKEN=0`), the rows marked Bearer need
no token, except `/__shutdown` and `/__control/*`, which always do.
`/__control/artifacts` refuses a relative path, a symbolic link, a path that is
not a directory, a filesystem root and your home directory. While the console
is off, `/` and `/mcp` answer JSON only, under the same client auth as the
routes (no token when client auth is off), and every `/_console/` path answers
`403 auth_off` (client auth off, non-loopback bind) or `404 not_found`
(turned off, files failed verification). `/_console/login` is the exception:
it needs only client auth on and a loopback bind, so artifacts sign-in keeps
working. `/__control/console-login` mints a console code only while the
console is on, and an artifacts code only while client auth is on, the bind is
loopback and a folder is mounted (`404 not_found`, "no artifacts folder is
mounted on this gateway"); any other body is `400 bad_request`.
`/_console/login` answers a cross-site or same-site request (`Sec-Fetch-Site`)
with `403 forbidden_origin` before it looks at the code, so such a request
never spends a code and never counts as a failed sign-in.

An old `/artifacts/...?token=<gateway token>` link (from an older gojo) still
signs in once: the gateway answers the same "Signed in" page, which moves on
to the same address without `token`, and starts a read-only browser session.
On a non-loopback bind it answers `403` instead. The raw-token
`gojo_artifacts` cookie that earlier versions set is no longer set or
accepted (`401`); the next sign-in deletes it.

Health JSON (`GET /`) keeps its earlier fields. `endpoint` and
`claude_code_endpoint` are both `http://127.0.0.1:<port>/mcp/<mcp-name>`, and
it adds `legacy_endpoint` (the deprecated `/<mcp-name>` form),
`legacy_aliases: true`, `console` (`"/"` or null),
`features: {console, artifacts, mcp_routes, console_login_bounce}` and
`api: {console: 1}`. `console_login_bounce: true` means the gateway signs
browsers in with the "Signed in" page and never sets a token cookie;
`gojo artifacts open` refuses a gateway without it ("the running gateway
predates safe sign-in; gojo mcp restart updates it").

The catalog (`GET /mcp`) is `{schema: 1, gateway, workspace, clients, servers,
warnings}`. `gateway` has `base`, `endpoint_template`, `auth_required`,
`fingerprint` and `engine_sha256`; `workspace` is `{name}` of the serving
workspace (null before the first manifest); `clients` lists the four client
ids with label and scope (`workspace` or `user`). Each server has `name`,
`url`, `legacy_url` (null for a reserved name), `kind`
(`command`, `url` or `mcpb`), `served`, `unavailable` (the reason or null),
`selected`, `configured`, `required_env` (names only), `tools`
(`{count, restricted}`; `count` is known only from an allow-list or a bundle
manifest), `bundle` (`{name, version, type}`, no hash) and `clients` (enabled
per client). It never contains a command, an upstream URL, an environment or
header value, or `user_config`.

## Console API

Base path `/_console/api/v1`. JSON in and out, `Cache-Control: no-store`.

| Method and path | Body | Answer |
|---|---|---|
| `GET /session` | | `{schema, expires_at, gateway: {version, port, auth_required, engine_sha256}, features: {console, artifacts, bridge, console_login_bounce}}`; `version` is the gojo version that started the gateway, or null; never the write token |
| `POST /logout` | `{}` | `{"ok": true}`; the session ends and the cookie is cleared |
| `GET /overview` | | `{schema, gateway: {running, pid, started_at, port, fingerprint, auth_required, mcp_routes, unavailable, legacy_aliases}, artifacts: {mounted, url, enabled_pref, folder}, workspaces: [{name, path, team, default, serving, profile, valid}], profiles: [{name, kind, dir, used_by}]}` |
| `GET /workspaces/<name>` | | `{schema, workspace: {name, path, team, branch, profile}, setup: {complete}, lock: {present, ok, problems}, repositories: [{ref, cloned, dirty, drift}], tasks: {active}, mcp: {servers: [{name, kind, needed, configured, missing, unavailable, enabled, registered}], unknown}, doctor}`; `doctor` is the last result the gateway holds for that workspace, or null |
| `POST /workspaces/<name>/doctor` | `{}` | `{schema, doctor: {ran_at, ok, failures, warnings, skipped, checks: [{level, text}]}}` (offline checks) |
| `POST /workspaces/<name>/mcp/<server>/clients/<client>` | `{"enabled": true}` or `false` | `{schema, server, client, enabled, registered, changed, notes}`; `registered` is read back from the client's file |
| `POST /workspaces/<name>/mcp/clients/sync` | `{}` | `{schema, ok, lines}` |
| `POST /workspaces/<name>/refresh` | `{}` | `202 {schema, job: {id, workspace, state: "queued"}}` |
| `GET /jobs/<id>` | | `{schema, job: {id, workspace, kind: "refresh", state, started_at, finished_at, steps: [{name, state, exit, lines, truncated}], doctor}}`; steps are `sync`, `clients`, `doctor` |

`enabled_pref` is `enabled` or `disabled` after `gojo artifacts up` or
`gojo artifacts down`, and null when nothing was chosen on this machine.
`repositories[].ref` is the repository path below the repositories root (for
example `shop/api`), and `dirty` is null when unknown. A job's `state` is
`queued`, `running`, `succeeded` or `failed`; a step's is `pending`,
`running`, `ok`, `failed` or `skipped`. A workspace whose Git environment is
not on this machine yet gets a reduced document (the lock problem says to run
Refresh) and refuses client switches.

Errors are `{"error": {"code": "<code>", "message": "<text>"}}`:

| Code | Status | When |
|---|---|---|
| `unauthorized` | 401 | no valid session |
| `forbidden_origin` | 403 | bad `Host`, a foreign `Origin`, a write without `Origin`, a cross-site `Sec-Fetch-Site`, a sign-in link opened from another site |
| `csrf` | 403 | a write without the right write token, `Content-Type` or `X-Requested-With`; every write from a read-only tab or an artifacts session |
| `auth_off` | 403 | client auth is off, or the gateway is not on loopback |
| `not_found` | 404 | unknown path, workspace or job; the console is turned off or its files failed verification |
| `bad_request` | 400 | invalid name, client or body |
| `too_large` | 413 | request body over 64 KiB |
| `rate_limited` | 429 | over 30 writes a minute in one session |
| `busy` | 409 | another change is running (a client switch or sync waited 10 seconds), or a Refresh is already queued or running for any workspace |
| `busy` | 503 | two reading gojo processes already run for the console, or 20 jobs are running |
| `bridge_unavailable` | 503 | the gateway cannot run gojo (its bridge file was missing or refused, gojo was changed under it, or the gateway is stopping); run `gojo mcp restart` |
| `timeout` | 504 | the gojo process did not finish in time |
| `internal` | 500 | anything else, including a response over 1 MiB |

## Sign-in, sessions and requests

- **Code.** 128 random bits, kept only as a hash, single use, 60 seconds, for
  one destination (the console or the artifacts); at most 4 live codes (the
  oldest is dropped). Only a Bearer request to `/__control/console-login`
  mints one. gojo hands the sign-in address to the system's browser opener,
  so the code is briefly on that opener's command line.
- **Where a code is accepted.** `/_console/login` accepts a request whose
  `Sec-Fetch-Site` is `none` (what a browser sends for an address the system
  opened), `same-origin` or absent. A link on another site (`cross-site` or
  `same-site`) gets `403 forbidden_origin` before the code is looked at.
- **Failed sign-ins.** A valid code always signs in. After 10 failed attempts
  within a minute, from any browser, further failed attempts get `429`
  (`Retry-After: 60`) for 60 seconds.
- **Session.** A new 256-bit id after each valid code, kept in memory as a
  hash; at most 8 sessions (the oldest is dropped); 8 hours, 30 minutes idle.
  The cookie is `gojo_console=<id>; Path=/; HttpOnly; SameSite=Strict;
  Max-Age=28800`. It holds a random id, never the gateway token. A console
  sign-in also gets a 128-bit write token, handed to the tab once in the
  "Signed in" page's `/#csrf=` address and never served again. An artifacts
  sign-in (and an old `?token=` link) gets none.
- **What a session opens.** The console page, the console API's reads, the
  JSON at `/` and `/mcp`, and `/artifacts/`. Never an MCP route, an alias,
  `/manifest.json`, `/__shutdown` or `/__control/*`. A session counts only
  when `Sec-Fetch-Site` is absent, `same-origin` or `none`.
- **Origin.** Only `/_console/**`, `/` and `/mcp` accept an `Origin` header,
  and only exactly `http://<Host>`. `Origin: null` and every other value get
  `403`. Every other path still refuses any `Origin`.
- **Writes** (every `POST` to the API, logout included) need all of: the
  session cookie, `Origin: http://<Host>`, `Content-Type: application/json`,
  `X-Requested-With: gojo-console` and `X-Gojo-CSRF` equal to the write token
  the sign-in handed to this tab. `Sec-Fetch-Site`, when sent, must be
  `same-origin`. The gateway answers no `OPTIONS` request, so a cross-origin
  page cannot get past the preflight these headers force.
- **Unread bodies.** A response sent before the gateway read the request body
  (a refusal, for example) closes the connection, on every path. The body is
  never read as a second request that skipped the checks.
- **Logs.** `code=` and `token=` query values are replaced with `<redacted>`
  in the gateway log.

## Response headers

Every response under `/_console/` (the "Signed in" page included), and the
console's answers at `/` and `/mcp`, carry:

```
Cache-Control: no-store
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Frame-Options: DENY
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

Assets (hash-named) use `Cache-Control: public, max-age=31536000, immutable`
instead. The page has no inline script or style.

Every response under `/artifacts/`, whatever its type (HTML, SVG, XML, PDF,
images, listings, redirects and errors), carries:

```
X-Content-Type-Options: nosniff
Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads; frame-ancestors 'none'
```

A document there runs in an opaque origin: it cannot read the cookie or call
the gateway, and its own requests are cross-site, so the browser sends them
without the session cookie. That is why an HTML artifact must be
self-contained (see [MCP servers](mcp.md)); a PDF opens in the browser's
built-in viewer (checked in Chrome and Edge). Artifacts carry no
`Cross-Origin-Resource-Policy`. The one exception is the page an old
`?token=` link answers: gateway markup with no script, sent with the console
headers above minus `Cross-Origin-Resource-Policy`.

## Limits

| What | Limit |
|---|---|
| Request body | 64 KiB |
| Response | 1 MiB |
| Writes | 30 a minute per session |
| gojo processes for reading | 2 (overview, workspace, doctor); a third request gets `503 busy` |
| Changes | one at a time across all workspaces (client switch, client sync, Refresh); a client change waits up to 10 s and a queued Refresh up to 60 s, then `busy` |
| Time per request | overview and workspace 20 s, client switch and client sync 60 s, doctor 120 s, Refresh 600 s; the process and its children are then stopped |
| gojo output read | 2 MiB per request |
| Refresh | one queued or running at a time, for any workspace; the last 20 jobs are kept; 500 lines per step |
| Sessions, codes | 8 sessions, 4 codes |

Sessions, codes, jobs and doctor results live in memory only; a restart
forgets them.

## Threats and controls

| Threat | Control |
|---|---|
| A web page in your browser writes to the gateway (CSRF) | `SameSite=Strict` cookie; every write needs the write token handed to that tab at sign-in, `X-Requested-With` and JSON, which force a preflight the gateway never answers; `Origin` must be the gateway's own; `Sec-Fetch-Site` must be same-origin |
| DNS rebinding | `Host` must be a loopback name with the gateway port on every path; the console also requires `Origin` to match `Host`; no console on a non-loopback bind |
| MCP clients lose the `Origin` protection | only `/_console/**`, `/` and `/mcp` accept an `Origin`, and only the exact own origin; routes, aliases, the manifest, `/artifacts` and `/__*` still refuse any |
| Session theft, cross-site scripting | `HttpOnly` cookie with a random id, not the token; CSP without inline code; React escaping and no `dangerouslySetInnerHTML` in the sources (tested); `frame-ancestors 'none'`, `X-Frame-Options: DENY`; `no-store`; no referrer |
| Token in a URL or the history | a one-time 60 s code instead of the token, also for `gojo artifacts open`; the gateway token is never in a URL, on a command line or in a cookie; the write token travels in an address fragment, which is never sent to a server, and the page removes it from the address bar and the history; codes are redacted in the log |
| A link on another site signs you in or spends your code | `/_console/login` refuses `cross-site` and `same-site` requests before it looks at the code; they never count as failures |
| Session fixation, guessing codes | a new session id only after a valid code; 128-bit codes; after 10 failures in a minute, failed attempts get `429`; a valid code always signs in |
| An artifact attacks the console | every file, listing and error under `/artifacts`, of any type (XML too), is sandboxed in an opaque origin; its requests are cross-site, so they carry no session cookie, and their `Origin: null` is refused; the cookie is `HttpOnly` |
| A refused request smuggles a second one | a response sent before the request body was read closes the connection, so the body is never parsed as a request that skipped the `Origin` and `Host` checks |
| Secrets in answers | answers are built field by field from allowlists; no environment or header value, command, upstream URL, `user_config` or bundle hash; the gateway replaces its token and every route credential value with `<redacted>`; the gojo side replaces every value in the credential store and the token, removes terminal escapes and masks URL userinfo and query values |
| The bridge environment is visible to other users | the spec (environment, proxy settings) is in an owner-only 0600 file passed as `--console-bridge-file`, never on the engine's command line; the engine refuses a link, a foreign owner or any group or other permission |
| Command injection, reading other files | fixed argv, no shell, an allowlist of six operations, names checked against `[A-Za-z0-9][A-Za-z0-9._-]*`, workspaces found by name in the registry, an explicit environment, stdin one JSON object then closed, timeouts and output caps |
| Installs or credentials from the browser | no operation for setup, `add-mcp`, credentials, `mcp use`, the token or trust; Refresh never passes `-y`, `--trust`, an install flag or `--update-lock`; prompts and the trust gate fail closed without a terminal |
| The console stops the gateway it runs on | the sync step always runs with `--no-mcp`; client switches do not change the routes the gateway serves |
| Writes without a session | every API write needs a session and its write token; `/__control/*` and `/__shutdown` accept only the Bearer token, never a cookie; no console while client auth is off |
| Exhaustion, racing changes | body and response caps, writes per minute, one change at a time across all workspaces, one Refresh at a time, two reading gojo processes, 8 sessions, 20 jobs |
| Changed or stale console files | every file is checked against `build-info.json` at start and served from memory; a mismatch turns the console off |
| Cookies are not separated by port | residual risk: the browser sends `gojo_console` to any `127.0.0.1` server you visit. Another local user who runs a server you open could capture a session. A stolen cookie gives read access to console data and artifacts, no writes: the write token is never served for a cookie. The cookie holds a random id, never the gateway token; sessions end after 30 idle minutes or 8 hours, on logout and on restart |
| The sign-in code on a command line | residual risk: the browser opener's command line briefly contains a one-time login code; whoever redeems that code first gets the console session, and a console sign-in includes write access. Artifacts sign-ins are read-only. The code is single use, expires after 60 seconds and is normally spent within a second |
| A child outlives the gateway | `gojo mcp down` and `gojo mcp restart` stop every child with the commands it started. Known limit: a child killed with SIGKILL without a SIGTERM first leaves its commands running until they finish |
| An alias hides a console path | the names `mcp`, `artifacts` and `manifest.json` have no alias; route names cannot start with `_`, so `/_console/` never meets a route |

## Troubleshooting

| You see | Do this |
|---|---|
| `the gateway is not running` | `gojo mcp up`, or `gojo artifacts up` for artifacts and the console alone, then `gojo console open`. |
| `the console needs client auth, which is off on this gateway` | Unset `GOJO_MCP_REQUIRE_TOKEN=0`, run `gojo mcp restart`, then `gojo console open`. |
| `the running gateway predates the console` | `gojo mcp restart`. |
| `the console is disabled on this gateway` | `gojo mcp logs` names the reason: `GOJO_MCP_CONSOLE=0`, a non-loopback bind, or `console disabled: console bundle ... not loaded` (reinstall gojo). |
| `could not open a browser here` | Run `gojo console open` in a desktop session on the same machine; the link is never printed. |
| The page says "Sign in from a terminal" | The browser has no session (expired, logged out, or the gateway restarted): `gojo console open`. |
| "This sign-in link is invalid, expired or already used" | `gojo console open` again; each link works once, for 60 seconds. |
| "Too many failed sign-ins" | Wait a minute, then `gojo console open`. |
| `sign-in links only work when gojo opens them` | The sign-in address was opened from a link on a web page. Run `gojo console open` (or `gojo artifacts open`) instead. |
| A "Read-only" banner; switches and **Log out** are disabled | This tab has no valid write token: you opened it yourself, or a newer sign-in replaced its session. Run `gojo console open`; the tab it opens can make changes. |
| "the running gateway predates safe sign-in" (from `gojo artifacts open`) | `gojo mcp restart`, then `gojo artifacts open`. |
| `/artifacts/` answers `401` | The browser has no session (an old bookmark or an old artifacts cookie): `gojo artifacts open`. |
| "Workspace data is unavailable" or `bridge_unavailable` | The gateway cannot run this gojo (it predates the console, gojo was upgraded under it, or `gojo mcp logs` reports a problem with `console-bridge.json`): `gojo mcp restart`. |
| `busy`, "another change (a refresh or a client sync) is running" | One change runs at a time, for all workspaces. Try again when it finishes. |
| Refresh fails in its sync step with a trust message | Run `gojo sync` in a terminal to review the change, then Refresh again. |
| A client switch shows "not synced" or "still listed" | **Sync clients**, or `gojo mcp clients`; a hand-made entry with the same name is never removed. |
