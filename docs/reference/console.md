# Gateway console

The gateway console is a local web page served by the MCP gateway on its own
port. It shows the workspaces and environments on this machine, each
workspace's MCP servers per client, and doctor results. It changes client
configuration, sets the variables the MCP servers use (write-only), and runs
a limited `gojo sync`; installs and the route selection stay in the
terminal. The gateway itself is described in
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
(`{"dest": "artifacts"}`), and the "Signed in" page moves on to `/artifacts/`,
or to `/artifacts/<workspace>/` when the code names a workspace
(`{"dest": "artifacts", "workspace": "<name>"}`). One session opens every
workspace's artifacts. That session gets no write token, so it can read the artifacts and (while the
console is on) the console's pages, but never make a change. `gojo docs view`
signs in the same way for the [Docs view](#docs-view)
(`{"dest": "docs", "workspace": "<name>", "repository": "<group>/<repo>"}`), also
without a write token; that one needs the console. Artifacts sign-in needs only client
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
| Overview | `/#/` | gateway (port, routes, auth, unavailable routes, the profile it serves), artifacts mount, registered workspaces (default and serving, with a link to each one's artifacts), environments (the served one marked "gateway serves it") | links; commands to run |
| Workspace | `/#/workspaces/<name>` | setup, lock, repositories (cloned, dirty, drift), active tasks, MCP servers by client (enabled and registered), last doctor result | client switches, **Sync clients**, **Run doctor**, **Refresh** |
| MCP servers | `/mcp` or `/#/mcp` | every route the gateway serves or cannot serve here: kind, state, tool count, needed variable names, the address with a copy button (`/profile/<profile>/mcp/<name>` while a profile is served, `/mcp/<name>` otherwise) and "Serving profile NAME."; for the serving workspace, each server's [variables](#variables) and whether a restart is needed | client switches and variables for the serving workspace |
| Environments | `/#/profiles` | environments (bundled, home, workspace, Git), the workspaces that use them, and the one the gateway serves ("gateway serves it"; a Git environment gets the mark only while the workspace's lock pins it and that commit is cached on this machine) | the command to switch |
| Docs | `/#/docs/<workspace>` and below | the workspace's [docs](#docs-view); in the menu only when the gateway serves them | none (read-only) |

## Docs view

`gojo docs view [<group>/<repo>]` opens it; so does **Docs** in the menu. It
shows, for each registered workspace on this machine that has any:

- **Workspace:** the context files in `context.source` (`docs/` or `context/`);
- **Repositories:** the docs about each repository, in
  `<context.source>/repos/<group>/<repo>/`;
- **Wiki:** the wiki folder.

A document is read from disk when you open it; the list is read when the page
loads, so reload the page to see new files. While a docs session is open
(`gojo docs`), each file it adds or changes under its repositories' docs is
listed too, marked "draft, not merged" with the session's name, next to the
workspace's version. A file it deletes is marked "deleted in draft". Changes
are measured from the commit where the session's branch left the team branch,
so newer docs in the workspace are not taken for drafts. For a session with
more than 1000 docs (or very many over all sessions), or when that commit is
unknown, every file that differs
from the workspace's own counts, and deletions are not marked. When you merge
the team branch into a session by hand, `gojo docs view` updates what it is
measured from. The drafts leave the view when the session is merged or its
worktree is removed.

Listed and served are only Markdown (`.md`, `.markdown`), Mermaid (`.mmd`,
`.mermaid`) and images (`.svg`, `.png`); never a dotfile, a symbolic link or a
file outside those folders. Raw HTML in Markdown is shown as text. A link to
another document stays in the view, a web address opens in a new tab, and a
link that leads elsewhere is not a link. Images from other sites are not
loaded: the view shows a link instead. Mermaid diagrams, also those in
Markdown, are drawn in the browser from files that ship with gojo; one that
cannot be drawn shows the reason and its source. An image that would keep the
browser busy for long is not drawn either: the view shows the reason and a link
that downloads the file. The view needs no network.

A folder below a name that starts with a dot (`.gojo`, `.claude`) is never
shown, whatever `domain.json` names. Neither is a file whose name is not UTF-8.
When a workspace has more files or folders than the limits below, the view says
that it does not list them all.

## What the console can change

| Action | Runs | Writes |
|---|---|---|
| Client switch (one server, one client) | `gojo mcp enable <server> --client <id>` or `gojo mcp disable <server> --client <id>` | `domain.local.json` `mcp.clients`, then that client's config file |
| Sync clients | `gojo mcp clients` | the four client config files |
| Set, replace or clear a variable | `gojo console api env-set` (the console's own operation; the value travels on stdin, never on a command line) | the credential store only (`~/.gojo.json`, or the file `GOJO_SECRETS_FILE` names); see [Variables](#variables) |
| Run doctor | `gojo doctor --json --offline` | nothing |
| Refresh | `gojo sync --no-plugins --no-mcp --no-agents`, then `gojo mcp clients` (skipped when the sync failed), then `gojo doctor --json --offline` | what `gojo sync` writes, minus the skipped parts |

Each action runs `gojo` as a child process of the gateway for one workspace,
named from the workspace registry; a request never carries a path. Stdin is
closed, so a prompt fails instead of waiting, and the trust gate fails closed:
a workspace with an unreviewed change fails Refresh until you run `gojo sync`
(or `gojo trust`) in a terminal, and refuses a variable change until you
trust it there. Git runs with `GIT_TERMINAL_PROMPT=0`.

Refresh is more than configuration. Its sync step can clone missing
repositories, fetch and fast-forward followed main clones and update
submodules, using your SSH agent and Git credentials. It never passes `--update-lock`, `--trust`,
`-y` or an install flag, and with `--no-mcp` it never restarts the gateway that
serves the page.

The console never installs anything, shows or sends back a credential value,
marks a server as needed (`gojo add-mcp`), changes the route selection
(`gojo mcp use`), switches an environment, starts, stops or restarts the
gateway, or touches the token. Where one of those is needed, the page shows
the command to run in a terminal (`gojo add-mcp <name>`, `gojo mcp use ...`
followed by `gojo mcp restart`, `gojo profile use <name>`, `gojo setup`,
`gojo sync`, `gojo mcp restart`).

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

**One change at a time.** Client switches, **Sync clients**, variable changes
and **Refresh** share one lock across all workspaces. A client switch, client
sync or variable change waits up to 10 seconds for a running change, then
answers `409 busy` ("another change (a refresh or a client sync) is running;
try again when it finishes"). Only one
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

## Variables

The MCP servers page lets you set, replace or clear the variables the serving
workspace's MCP servers use. It writes the same credential store as the hidden
prompt `gojo add-mcp <name>` shows, but it may write less than that prompt.

**Why the console is narrower than the terminal.** `gojo console open` mints
its sign-in code for the gateway token, and every MCP client configuration
holds that token (Cursor and Claude Desktop keep it in their files). So a
console session does not prove that you are at your own terminal. The console
therefore only writes a value where it is data for a server, never where it
picks what runs or where a server connects.

**Which names.** For each server in the workspace's catalog: its
`requiredEnv` and every `${VAR}` its definition references. You cannot add
another name; it would never reach a server. A name gets an editor only when
all of these hold:

- a route the workspace selects uses it (the workspace's trust covers only
  its selected routes);
- it is not on the deny-list below;
- every reference to it, in every route of the catalog (selected or not,
  since the workspaces of one environment share its routes), is in a value
  slot:
  - the route's `requiredEnv`, which exports the name as it is;
  - a header value, except in the headers that choose where a request goes
    (`Host`, `:authority`, `Forwarded`, `X-Host`, `X-Rewrite-URL`,
    `X-Forwarded-*`, `X-Original-*`);
  - an `env` value whose key is a valid name, not on the deny-list;
  - the path or query of a URL, after its host: never the scheme or host, so
    not a `${X}` between `scheme://` and the first `/`, `?` or `#`
    (`https://api.example.com${SUFFIX}`), nor one in a URL that does not
    start with `scheme://` (`${BASE_URL}/mcp`);
  - a `tool_defaults` argument value;
  - an MCP Bundle `user_config` value, when the bundle file is on this
    machine and its manifest declares the key, as neither a file nor a
    directory, and itself puts `${user_config.<key>}` only into `env` values
    under allowed keys;
- none of those slots sits under a name that names a location or a program
  (below).

**Location and program words.** A value under a name such as `JIRA_URL`,
`GITHUB_API_URL` or `MCP_SHELL_COMMAND` picks where a server connects or what
it runs, so the console does not write it. gojo tests four kinds of names: a
`requiredEnv` name, an `env` key (in the catalog and in a bundle's
`mcp_config`), a `user_config` key, and a `tool_defaults` argument key at any
depth. It splits the name into words at `_`, `-`, `.` and at a change from
lower to upper case, and compares whole words, so `SQLSERVER_PASSWORD` stays
settable while `DB_SERVER` does not. A plural counts as the word (`FILES`,
`ADDRESSES`, `REGISTRIES`). These words count anywhere in the name: `file`,
`path`, `dir`, `directory`, `folder`, `url`, `uri`, `host`, `hostname`,
`endpoint`, `server`, `domain`, `subdomain`, `addr`, `address`, `socket`,
`port`, `cmd`, `command`, `exec`, `exe`, `executable`, `bin`, `binary`,
`shell`, `helper`, `program`, `script`, `plugin`, `module`, `lib`,
`library`, `hook`, `webhook`, `callback`, `redirect`, `config`, `store`,
`cert`, `proxy`, `proxies`, `registry`, `index`, `authority`, `provider`,
`issuer`. These count only as the last word: `base`, `origin`, `home`,
`root`, `site`, `instance`, `account`; so `OPENAI_API_BASE` and
`SNOWFLAKE_ACCOUNT` are terminal-only while `KNOWLEDGE_BASE_ID` and
`ACCOUNT_ID` are not. `GOOGLE_APPLICATION_CREDENTIALS` holds a file path, so
it is terminal-only too. A header name is never tested, and a variable used
only inside a header value or a URL path is not tested under its own name.
The lists are in `src/core/credential-names.mjs`. A name written as one word
(`JIRAURL`) cannot be split, and passes.

A reference anywhere else keeps the name terminal-only: the command and
every one of its arguments, whatever flag comes before (on Windows, `npx`,
`npm`, `pnpm` and `yarn` are `.cmd` shims, and the command line is parsed
again), `cwd`, a URL's scheme or host (for example
`https://${JIRA_HOST}/...`), a key of any object, or a bundle key that its
manifest does not declare or places anywhere else. Such a row
is marked **terminal only**: its buttons are disabled, and below the server
the page gives the reason in a sentence and the command for a terminal. The
API names the reason in the row's `reason`, the first of these that applies:

| Reason | Meaning | In a terminal |
|---|---|---|
| `unsafe_slot` | some route of the catalog uses it outside a value slot, or under a location or program name (its own `requiredEnv` name included), or through a bundle whose manifest does not declare the key, declares a file or directory, or places it elsewhere | `gojo add-mcp <route>` |
| `not_selected` | only routes this workspace does not select use it | `gojo add-mcp <route>` (it selects the route) |
| `bundle_unknown` | a selected bundle passes it through `user_config`, and the bundle file is not on this machine, so gojo cannot read where the bundle puts the value. gojo reads the manifest from the unpacked bundle, or from the `.mcpb` file itself when its SHA-256 matches the catalog's pin, so a bundle the gateway has not unpacked yet is enough. Reading a `.mcpb` file gets at most 10 seconds, and all such reads for one page or change 12 seconds; a bundle not read in time also shows `bundle_unknown` | `gojo mcp bundle sync` (`gojo setup` and `gojo new` run it too; **Refresh** does not), then reload the page; or `gojo add-mcp <route>` |

**The deny-list.** `gojo run` exports every stored value into the commands it
starts, so the console refuses names that change how programs start or where
they read settings, even when a catalog declares them, in any letter case:

- the shell and its start-up, prompt and history settings (`PATH`,
  `BASH_ENV`, `ENV`, `PS1` to `PS4`, `SHELLOPTS`, `PROMPT_COMMAND`,
  `HISTFILE`, `BASH_` and `ZSH_` names, ...), terminals, editors, pagers and
  browsers (`TERMINFO`, `LESSOPEN`, `MANPAGER`, `BROWSER`, ...);
- the loader, allocator, locale and name-resolver settings of the C library
  (`LD_`, `DYLD_`, `GLIBC_` and `MALLOC_` names, `GCONV_PATH`, `LOCPATH`,
  `HOSTALIASES`, `RES_OPTIONS`, `RESOLV_HOST_CONF`, ...);
- the options and search paths of Node, Python, Perl, Ruby, Java, .NET, Go,
  Rust, Deno, Bun and Electron and of their package managers and build tools
  (`NODE_`, `PYTHON`, `PERL`, `RUBY`, `DOTNET_`, `COR_`, `COMPLUS_`,
  `COREHOST_`, `CARGO_`, `RUSTUP_`, `YARN_`, `PNPM_`, `COREPACK_`, `GEM_`,
  `BUNDLE_`, `PIPX_`, `POETRY_`, `CONDA_` prefixes, `JAVA_HOME`, `CLASSPATH`,
  `MAVEN_HOME`, `GRADLE_USER_HOME`, `GOFLAGS`, `GOPROXY`, `GOBIN`, `RUSTC`,
  `RUSTC_WRAPPER`, ...);
- proxy, CA and TLS settings (`HTTPS_PROXY`, `SSL_CERT_FILE`, `OPENSSL_`
  names, `SSLKEYLOGFILE`, ...);
- files and services that hold other credentials or settings (`KUBECONFIG`,
  the AWS config and credentials files, `AZURE_CONFIG_DIR`, `CLOUDSDK_`
  names, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `DOCKER_HOST`,
  `DOCKER_CONFIG`, `DOCKER_CONTEXT`, `DOCKER_CERT_PATH`, `DOCKER_TLS_VERIFY`,
  `GNUPGHOME`, `GCM_` names, `SUDO_ASKPASS`, `DBUS_SESSION_BUS_ADDRESS`,
  ...), browser automation (`PUPPETEER_`, `PLAYWRIGHT_`) and Windows
  PowerShell (`PSModulePath`, ...);
- the tools gojo drives and gojo itself (`GIT_`, `SSH_`, `GOJO_`, `CLAUDE_`,
  `CODEX_`, `ANTHROPIC_`, `npm_config_`, `UV_`, `PIP_` prefixes), `XDG_` and
  `LC_` names, and every name the gateway passes through from your shell;
- any name that ends in `_PROXY`, `_OPTS`, `_OPTIONS`, `_ASKPASS`, `_PAGER`,
  `_EDITOR`, `_BROWSER` or `_PRELOAD`.

The full list is `CONSOLE_ENV_DENY` in `src/core/credential-names.mjs`; the
gateway checks the same list. A denied name gets no row on the page; when a
server requires it, the server lists it as missing with `gojo add-mcp <route>`
to run in a terminal.

**What the page shows.** For each name: required or optional, and one state:

| State | Meaning |
|---|---|
| set | a value is in the credential store |
| from environment | not stored; the gateway got a value from the shell it started in |
| not set | neither |

and, for a server the gateway serves, **restart needed** (below). A server
the gateway does not serve (not selected, unavailable here, or in a workspace
the gateway does not serve) shows **not served** instead and no restart
state; "from environment" is not known for it. The page never receives a
value: not when it loads, not after a change.

The workspace page of the served workspace lists servers with missing
variables under "Missing variables can be set on the MCP servers page", each
with a link **Set variables for &lt;server&gt;**; a server with a missing name
the console cannot set keeps `gojo add-mcp <server>` there instead.

**Changing a value.** **Set…** (or **Replace…**) opens a password field
("Value for NAME", or "New value for NAME") with **Save** and **Cancel**
(Enter saves, Escape cancels). It is never filled in for you, browsers and
password managers are told not to offer, fill or save it, and it is emptied
on every attempt, whether the save succeeds or not. Under it the page notes
"Stored in gojo's credential store on this machine (~/.gojo.json by
default); shared by: ..." and the servers that use the name. **Clear**
appears only for a stored value and asks first: "Remove NAME from gojo's
credential store on this machine (~/.gojo.json by default)? Every server and
workspace that uses this name loses it." A value is 1 to 8192 characters,
not whitespace only, with no control character: no C0 control (tab, CR and
LF included), DEL, C1 control, U+2028 or U+2029, no lone surrogate, and no
`${` (it would read as a reference to another variable). An empty value is
refused (use **Clear**). The page, the gateway and gojo all check these
rules; the gateway and gojo answer `400 invalid_value`. A request changes at
most 16 names and carries at most 64 KiB in total (a larger body gets
`413 too_large`); the page sends one name at a time. A change takes the
same one-change-at-a-time lock as a client switch (`409 busy`) and times out
after 30 seconds.

**Trust.** The workspace as it is now must match what this machine already
trusts; gojo never asks and never records new trust here. A workspace whose
files changed since you trusted it, or that was never trusted on this
machine, refuses the write (`untrusted_workspace`). In a terminal, run
`gojo sync` and accept the change (or review it with `gojo trust --show`,
then run `gojo trust`), then try again. **Refresh** does not trust anything,
so it does not fix this. A workspace whose Git environment is not on this
machine yet refuses the write too; run **Refresh** first.

A write can also be refused because it would change a trust check
(`409 trust_surface_change`). The trust check hides every stored value of 4
or more characters from the files it compares, and the store is shared by
every workspace on this machine. So storing or clearing a value that also
appears in a workspace's files would change that workspace's trust check:
the console would lock it out, or hide that text from its next review.
Under the store's lock, just before it writes, gojo recomputes the check
with the proposed store for this workspace, which must stay trusted, and
for every other registered workspace it can read without the network,
trusted or not, whose check must not move. A workspace whose Git environment
is not on this machine, or that cannot be read, is skipped. A value counts
wherever it appears in those files, also inside a longer text, so a short
value such as `admin` is refused more often. Nothing is
written, and the message names the variables and the workspaces, never a
value. For this workspace alone it reads "storing NAME would change this
workspace's trust check, because the value appears in its trusted files; set
it in a terminal with gojo add-mcp ROUTE and review trust there
(gojo trust --show, then gojo trust)"; a refused clear starts "clearing
NAME" and says to remove it from the credential store in a terminal. When
other workspaces are affected it names them: "storing NAME would change the
trust check of workspaces alpha (this workspace), beta, because the value
appears in their trusted files; set it in a terminal with gojo add-mcp ROUTE
and review trust in each of them (gojo trust --show, then gojo trust)".
Several variables are separated by "; ". Do that in a
terminal: set the value with `gojo add-mcp <route>`, or, to remove it,
delete the name from the store file (`~/.gojo.json` or `GOJO_SECRETS_FILE`)
in an editor, since no gojo command removes a stored value. Then review
trust for each named workspace with `gojo trust --show --workspace <dir>`
and record it with `gojo trust --workspace <dir>`.

**Where it goes.** The credential store is `~/.gojo.json` (mode 0600), or the
file `GOJO_SECRETS_FILE` named when the gateway started. It is flat and per
user: a name holds one value for every server that uses it and for every
workspace on this machine, so the page lists the servers that share it.
`gojo env` lists the names and `gojo run` exports the values. Nothing else is
written: no workspace file, no `domain.json`, no client config, no log line
with a value. The gateway logs one line per successful change with names
only ("console env (workspace W): set A, B; cleared C"); it never logs the
request body, a value, what it sends gojo, the nonce or the digests below,
nor what gojo prints on stderr during the change. It removes the submitted
values (4 or more characters) from everything that request answers; after a
successful change it keeps removing each stored value from its later
answers (doctor, Refresh, workspace pages) until it stops. That list lives in
memory only and holds the newest 256 values. Values of a refused change, or
of one whose outcome is unknown (a timeout or an internal error), are removed
from that request's answers only.

**Applying it.** The gateway hands values to the MCP servers when it starts,
so a change takes effect after `gojo mcp restart` (`gojo mcp up` restarts it
too when the stored values changed). The console never restarts the gateway.
After a change to a server it serves, the page shows "Saved. Restart the
gateway to apply." (or "Removed NAME from gojo's credential store. Restart
the gateway to apply.") and `gojo mcp restart` to copy; after a change only unserved
servers use, it shows "Saved NAME. No server this gateway runs uses it." The
workspace page repeats "Restart the gateway to apply the stored variables it
does not have yet" while any is pending. A refused change shows "Could not
change NAME" (or "Could not change the variable" when no name is known) with
the error code and the gateway's message, never the value.

**Restart needed.** A name you set or cleared in the console since the
gateway started shows "restart needed" until the gateway restarts, as long
as the store holds a value for it or the gateway runs with one, even when
you saved the value it already runs with: saving a guess must not reveal
whether it matches the running value. A name you set and then cleared that
the gateway never had needs no restart. A change that timed out or failed
inside gojo is treated the same way, since the store may have changed: the
name needs a restart if a value reached the store or the gateway holds one.
For changes made outside the console
(in a terminal), the gateway compares values without moving them: for each
request it picks a fresh random nonce, gojo answers with an HMAC-SHA256 of
each stored value under that nonce, and the gateway compares it with the same
HMAC of the value it started with. A name the gateway started without, or
with a different value, needs a restart. The digests are removed before the
answer leaves the gateway. A value that came only from your shell is never
reported as stale. Right after `gojo mcp restart`, no name needs a restart.
Known limit: a value removed from the store outside the console (by editing
the file) while the gateway still holds it is not flagged; `gojo mcp restart`
still applies the change.

**Read-only tabs.** A [read-only tab](#read-only-tabs), a gateway whose
session reports no `env_write` feature, and the page of any workspace other
than the one the gateway serves show the states but disable the actions, and
say why: run `gojo console open` for a tab that can make changes,
`gojo mcp restart` for a gateway that predates variable editing, or
`gojo add-mcp <name>` in a terminal.

## Addresses

One port, one token. Every path checks that `Host` is a loopback name with the
gateway's port.

| Method and path | Access | Answer |
|---|---|---|
| `GET /` | Bearer, or a browser session | Bearer: health JSON. Session: the console page for a browser (`Accept: text/html`), otherwise health JSON. Neither: `401`, as a short sign-in page (no script) for a browser |
| `GET /mcp`, `GET /mcp/` | Bearer, or a browser session | the same, with the catalog JSON (below) instead of health |
| `GET/POST/DELETE /profile/<profile>/mcp/<name>` | Bearer | the MCP route, when `<profile>` is the profile the gateway serves (compared byte for byte, not percent-decoded) |
| `GET/POST/DELETE /profile/<other>/mcp/<name>` | Bearer | `409`, JSON-RPC error `-32001`: "this gateway serves gojo profile SERVED, not the one in this URL; run gojo mcp up in the workspace you want, then reload this MCP client" |
| `GET/POST/DELETE /profile/<profile>/mcp/<name>` while no profile is served | Bearer | `409`, JSON-RPC error `-32001`: "this gateway serves no gojo profile; run gojo mcp up in the workspace you want (or use /mcp/<name>), then reload this MCP client" |
| `GET /profile/<organization>/artifacts/...` | Bearer, or a browser session (console or artifacts sign-in) | an organization's shared artifacts, from its one clone on this machine: `/profile/<organization>/artifacts/` lists the folders that are here and `/profile/<organization>/artifacts/<folder>/...` is one of them; every answer is sandboxed like `/artifacts/`. The organization's name is not a profile name: this address never gets the `409` above |
| any other path under `/profile` (`/profile`, `/profile/<profile>`, `/profile/<profile>/mcp`, a fourth segment, a segment that is not a valid name), or an unknown route under the served profile | Bearer | `404 Not Found` |
| `GET/POST/DELETE /mcp/<name>` | Bearer | the MCP route of whatever profile the gateway serves, unchanged from 0.38 (not deprecated) |
| `GET/POST/DELETE /<name>` | Bearer | deprecated alias with `Deprecation: true` and `Link: <http://127.0.0.1:<port>/profile/<profile>/mcp/<name>>; rel="successor-version"`; none for the names `mcp`, `artifacts`, `manifest.json`, `profile` |
| `GET /manifest.json`, `GET /.well-known/gojo-mcp-manifest.json` | Bearer | the MCP manifest |
| `GET /artifacts/...` | Bearer, or a browser session (console or artifacts sign-in) | every workspace's artifacts, while they are mounted: `/artifacts/` lists the workspaces and `/artifacts/<workspace>/...` is one workspace's folder; every answer is sandboxed (see [Response headers](#response-headers)) |
| `POST /__shutdown` | Bearer only, also with client auth off | stops the gateway |
| `POST /__control/artifacts` | Bearer only, also with client auth off | body `{"enabled": true, "map": "<absolute path>"}` (the workspace list gojo writes), `{"enabled": true, "dir": "<absolute path>"}` (one folder at `/artifacts/`, for older gojo versions) or `{"enabled": false}`; answers `{"artifacts": "/artifacts"}` or `{"artifacts": null}` |
| `POST /__control/console-login` | Bearer only, also with client auth off | body `{}` (the console) or `{"dest": "console"}` or `{"dest": "artifacts"}` or `{"dest": "docs"}`, the last two optionally with `"workspace": "<name>"`, and docs with a workspace optionally with `"repository": "<group>/<repo>"`; answers `{"code": "<one-time code>", "expires_in": 60, "dest", "path": "/_console/login?code=<code>"}` |
| `GET /_console/login?code=<code>` | the one-time code; refused for a cross-site or same-site request | `200`, the "Signed in" page with the session cookie; it moves on to `/#csrf=<write token>` (console), `/artifacts/` or `/artifacts/<workspace>/` (artifacts), or `/#/docs...` (docs) |
| `GET /_console/assets/<file>` | none (static files, no data) | one file of the verified bundle, looked up by exact name in memory |
| `GET`, `POST /_console/api/v1/...` | browser session; writes also need the write token and headers | the console API (below) |

The `/profile/...` rows are checked like every Bearer row before the profile
segment is read: an `Origin` header or a non-loopback `Host` gets `403`, and,
with client auth on, a missing or wrong token gets `401`. Only a request that
passes these checks gets a `409` naming the served profile.

With client auth off (`GOJO_MCP_REQUIRE_TOKEN=0`), the rows marked Bearer need
no token, except `/__shutdown` and `/__control/*`, which always do.
`/__control/artifacts` refuses a relative path, a symbolic link, a path that is
not a directory, a filesystem root and your home directory; the same rules
apply to every folder in the workspace list, where a bad one is left out. A
`map` must be a regular file of at most 1 MiB with the list in it. While the console
is off, `/` and `/mcp` answer JSON only, under the same client auth as the
routes (no token when client auth is off), and every `/_console/` path answers
`403 auth_off` (client auth off, non-loopback bind) or `404 not_found`
(turned off, files failed verification). `/_console/login` is the exception:
it needs only client auth on and a loopback bind, so artifacts sign-in keeps
working. `/__control/console-login` mints a console code only while the
console is on, and an artifacts code only while client auth is on, the bind is
loopback and artifacts are mounted (`404 not_found`, "no artifacts folder is
mounted on this gateway"); a workspace name that is not in the list is also
`404 not_found`; any other body is `400 bad_request`.
`/_console/login` answers a cross-site or same-site request (`Sec-Fetch-Site`)
with `403 forbidden_origin` before it looks at the code, so such a request
never spends a code and never counts as a failed sign-in.

An old `/artifacts/...?token=<gateway token>` link (from an older gojo) still
signs in once: the gateway answers the same "Signed in" page, which moves on
to the same address without `token`, and starts a read-only browser session.
On a non-loopback bind it answers `403` instead. The raw-token
`gojo_artifacts` cookie that earlier versions set is no longer set or
accepted (`401`); the next sign-in deletes it.

Health JSON (`GET /`) keeps its earlier fields. `profile` is the profile the
gateway serves (null when it serves none). `endpoint` and
`claude_code_endpoint` are both
`http://127.0.0.1:<port>/profile/<profile>/mcp/<mcp-name>` (the `/mcp/` form
when no profile is served), `mcp_endpoint` is
`http://127.0.0.1:<port>/mcp/<mcp-name>`, and
it adds `legacy_endpoint` (the deprecated `/<mcp-name>` form),
`legacy_aliases: true`, `console` (`"/"` or null),
`features: {console, artifacts, docs, mcp_routes, console_login_bounce, artifacts_map, artifacts_organizations}` and
`api: {console: 1}`. `console_login_bounce: true` means the gateway signs
browsers in with the "Signed in" page and never sets a token cookie;
`gojo artifacts open` refuses a gateway without it ("the running gateway
predates safe sign-in; gojo mcp restart updates it").

The catalog (`GET /mcp`) is `{schema: 1, gateway, workspace, clients, servers,
warnings}`. `gateway` has `base`, `profile` (the served profile or null),
`endpoint_template` (the profile form when a profile is served),
`auth_required`, `fingerprint` and `engine_sha256`; `workspace` is `{name}`
of the serving workspace (null before the first manifest); `clients` lists
the four client ids with label and scope (`workspace` or `user`). Each
server has `name`, `url` (the profile form when a
profile is served), `mcp_url` (the `/mcp/<name>` form), `legacy_url` (null
for a reserved name), `kind`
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
| `GET /session` | | `{schema, expires_at, gateway: {version, port, auth_required, engine_sha256}, features: {console, artifacts, docs, bridge, console_login_bounce, env_write}}`; `version` is the gojo version that started the gateway, or null; `env_write` is true when this gateway can set variables and the session came from a console sign-in (false for an artifacts, docs or `?token=` session); never the write token |
| `POST /logout` | `{}` | `{"ok": true}`; the session ends and the cookie is cleared |
| `GET /overview` | | `{schema, gateway: {running, pid, started_at, port, fingerprint, auth_required, mcp_routes, unavailable, legacy_aliases, profile}, artifacts: {mounted, url, enabled_pref, folder}, workspaces: [{name, path, team, default, serving, profile, valid, artifacts, artifacts_url}], profiles: [{name, kind, dir, used_by, serving}]}`; `gateway.profile` is the served profile or null; while a profile is served, each profile row has `serving`, true only for the one whose name and resolved directory both match it; a Git profile's `dir` is its locked commit's cache on this machine, or null when the workspace's lock does not pin it or the commit is not cached, and a row without `dir` is never `serving`; a workspace's `artifacts` is its folder relative to the workspace, or null, and `artifacts_url` is its page while it is served, else null |
| `GET /workspaces/<name>` | | `{schema, workspace: {name, path, team, branch, profile}, setup: {complete}, lock: {present, ok, problems}, repositories: [{ref, cloned, dirty, drift}], tasks: {active}, mcp: {servers: [{name, kind, needed, configured, missing, unavailable, enabled, registered, env}], unknown, restart_needed}, doctor}`; `doctor` is the last result the gateway holds for that workspace, or null; `env` is described below the table |
| `POST /workspaces/<name>/doctor` | `{}` | `{schema, doctor: {ran_at, ok, failures, warnings, skipped, checks: [{level, text}]}}` (offline checks) |
| `POST /workspaces/<name>/mcp/<server>/clients/<client>` | `{"enabled": true}` or `false` | `{schema, server, client, enabled, registered, changed, notes}`; `registered` is read back from the client's file |
| `POST /workspaces/<name>/mcp/clients/sync` | `{}` | `{schema, ok, lines}` |
| `POST /workspaces/<name>/env` | `{"set": {"NAME": "value"}, "clear": ["NAME"]}` (either may be left out) | `{schema, changed: {set, cleared}, mcp: {servers: [{name, env}], restart_needed}, restart_command: "gojo mcp restart"}`; names only, never a value |
| `POST /workspaces/<name>/refresh` | `{}` | `202 {schema, job: {id, workspace, state: "queued"}}` |
| `GET /jobs/<id>` | | `{schema, job: {id, workspace, kind: "refresh", state, started_at, finished_at, steps: [{name, state, exit, lines, truncated}], doctor}}`; steps are `sync`, `clients`, `doctor` |

| `GET /docs` | | `{schema, workspaces: [{name}]}`; the workspaces that have a docs folder now |
| `GET /docs/<workspace>` | | `{schema, workspace: {name}, truncated, context: {path, files: [{path, size}]}, wiki: {path, files}, drafts: [{session, files: [{path, size, state}]}]}`; the first `path` is the folder relative to the workspace, a file's is relative to that folder; `state` is `new`, `changed` or `deleted` (then there is no such draft to read) |
| `GET /docs/<workspace>/context/<path>`, `.../wiki/<path>`, `.../draft/<session>/<path>` | | the file: `text/plain` for Markdown and Mermaid, `image/svg+xml` or `image/png`; `404 not_found` for anything not servable, `413 too_large` above the limit, `422 not_drawn` for an image that takes too long to draw, with the reason. With `?download` any of these files comes as an attachment |

`enabled_pref` is `enabled` or `disabled` after `gojo artifacts up` or
`gojo artifacts down`, and null when nothing was chosen on this machine.
`repositories[].ref` is the repository path below the repositories root (for
example `shop/api`), and `dirty` is null when unknown. A job's `state` is
`queued`, `running`, `succeeded` or `failed`; a step's is `pending`,
`running`, `ok`, `failed` or `skipped`. A workspace whose Git environment is
not on this machine yet gets a reduced document (the lock problem says to run
Refresh) and refuses client switches.

Each server's `env` is a list of `{name, required, stored, used_by, settable,
reason, present, restart_needed}`: `required` when the name is in that
server's `requiredEnv`, `settable` when the console may write the name (see
[Variables](#variables); only those can be written), `reason` on a row that
is not settable (`not_selected`, `unsafe_slot` or `bundle_unknown`), `stored`
when the credential store holds a non-empty value,
`used_by` the servers in this catalog that use the name, `present` when the
gateway was started with a value, and `restart_needed` as described under
[Variables](#variables). `present` and `restart_needed` are null for a server
the gateway does not serve ("not served"), and only served servers count
toward `mcp.restart_needed`, which is null for a workspace the gateway does
not serve.

The env write refuses with `400 bad_request` an empty request, more than 16
names, a name that does not match `[A-Za-z_][A-Za-z0-9_]*` (at most 128
characters), a name listed twice in `clear` or both set and cleared, and any
other body shape. Clearing a name that is not stored is not an error.

Errors are `{"error": {"code": "<code>", "message": "<text>"}}`:

| Code | Status | When |
|---|---|---|
| `unauthorized` | 401 | no valid session |
| `forbidden_origin` | 403 | bad `Host`, a foreign `Origin`, a write without `Origin`, a cross-site `Sec-Fetch-Site`, a sign-in link opened from another site |
| `csrf` | 403 | a write without the right write token, `Content-Type` or `X-Requested-With`; every write from a read-only tab or an artifacts session |
| `untrusted_workspace` | 403 | a variable change for a workspace whose files changed since this machine trusted it, or that this machine never trusted |
| `unknown_variable` | 400 | a name the console cannot write for this workspace: no server of its catalog uses it, or its row has no editor (`not_selected`, `unsafe_slot`, `bundle_unknown`); the message gives the reason and the terminal command: `gojo add-mcp <route>`, or for a bundle `gojo mcp bundle sync` |
| `denied_variable` | 400 | a name on the console's deny-list |
| `invalid_value` | 400 | a value that is not a string, empty, whitespace only, over 8192 characters, or holds a control character, U+2028, U+2029, a lone surrogate or `${` |
| `trust_surface_change` | 409 | storing or clearing the value would change the trust check of a workspace registered on this machine; the message names the variables and workspaces; nothing was written |
| `auth_off` | 403 | client auth is off, or the gateway is not on loopback |
| `not_found` | 404 | unknown path, workspace, job or document; the console is turned off or its files failed verification |
| `bad_request` | 400 | invalid name, client or body |
| `too_large` | 413 | request body over 64 KiB, or a document over its limit |
| `not_drawn` | 422 | an image of the docs over a drawing limit; the message is the reason |
| `rate_limited` | 429 | over 30 writes a minute in one session |
| `busy` | 409 | another change is running (a client switch, client sync or variable change waited 10 seconds), or a Refresh is already queued or running for any workspace |
| `busy` | 503 | two reading gojo processes already run for the console, or 20 jobs are running |
| `bridge_unavailable` | 503 | the gateway cannot run gojo (its bridge file was missing or refused, gojo was changed under it, or the gateway is stopping); run `gojo mcp restart` |
| `timeout` | 504 | the gojo process did not finish in time |
| `internal` | 500 | anything else, including a response over 1 MiB |

## Sign-in, sessions and requests

- **Code.** 128 random bits, kept only as a hash, single use, 60 seconds, for
  one destination (the console, the artifacts or the docs); at most 4 live codes (the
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
  or docs sign-in (and an old `?token=` link) gets none.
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
instead. The page has no inline script or style. The two Web Workers of the
Docs view (`markdown-<hash>.js`, `mermaid-<hash>.js`) have a stricter policy of
their own, so nothing they run can send a request:

```
Content-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'
```

A docs file is sandboxed without scripts, so that an SVG opened on its own
cannot run any:

```
Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

Every response under `/artifacts/` and `/profile/<organization>/artifacts/`, whatever its type (HTML, SVG, XML, PDF,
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
| Response | 1 MiB (not the docs) |
| Docs | 1 MiB for a text, 8 MiB for an image; 3000 files and 16 folder levels listed per workspace, 3000 folders and 50,000 entries looked at |
| Docs images that are drawn | an SVG up to 2 MiB with 30,000 shapes, and 10,000 more that its references (`<use>`, patterns, masks) add; each use of a mask or a filter counts 100 more, of a pattern 40. No SVG with a circular reference, text entities that refer to each other, a style sheet from elsewhere, another document inside, or an animation that changes references. A PNG, and the pictures in an SVG together (PNG, JPEG or GIF), up to 50 million pixels. The limits are for one image, not for a page with many |
| Writes | 30 a minute per session |
| gojo processes for reading | 2 (overview, workspace, doctor); a third request gets `503 busy` |
| Changes | one at a time across all workspaces (client switch, client sync, Refresh); a client change waits up to 10 s and a queued Refresh up to 60 s, then `busy` |
| Time per request | overview and workspace 20 s, client switch and client sync 60 s, doctor 120 s, Refresh 600 s; the process and its children are then stopped |
| gojo output read | 2 MiB per request |
| Refresh | one queued or running at a time, for any workspace; the last 20 jobs are kept; 500 lines per step |
| Variables | 16 names and 64 KiB a request; a value 1 to 8192 characters; 30 s per change |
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
| A document or diagram attacks the console | Markdown becomes page elements, never HTML; only `http`, `https` and `mailto` links and images from the docs; Markdown and Mermaid run in Web Workers that may send no request and are ended after 15 seconds; a diagram is shown as an image, where scripts and links do nothing; an SVG file is served sandboxed without scripts |
| The Docs view shows other files | names are looked up in the list gojo writes, never used as paths; files are opened one folder at a time without following links; documentation types only, no dotfiles, size limits; an open session's folder must be inside the workspace and a worktree of its own repository |
| A pulled file runs a command | a task record that is in Git is ignored, whoever added it; Git reads a session's worktree without hooks, `core.fsmonitor` or fetching missing objects, and never takes a plain folder for a repository |
| A docs image freezes the browser | the gateway counts what an image would draw and refuses one over the limits |
| A refused request smuggles a second one | a response sent before the request body was read closes the connection, so the body is never parsed as a request that skipped the `Origin` and `Host` checks |
| Secrets in answers | answers are built field by field from allowlists; no environment or header value, command, upstream URL, `user_config` or bundle hash; the gateway replaces its token and every route credential value with `<redacted>`; the gojo side replaces every value in the credential store and the token, removes terminal escapes and masks URL userinfo and query values |
| The bridge environment is visible to other users | the spec (environment, proxy settings) is in an owner-only 0600 file passed as `--console-bridge-file`, never on the engine's command line; the engine refuses a link, a foreign owner or any group or other permission |
| Command injection, reading other files | fixed argv, no shell, an allowlist of six operations, names checked against `[A-Za-z0-9][A-Za-z0-9._-]*`, workspaces found by name in the registry, an explicit environment, stdin one JSON object then closed, timeouts and output caps |
| Installs or trust from the browser | no operation for setup, `add-mcp`, `mcp use`, the token or trust; Refresh never passes `-y`, `--trust`, an install flag or `--update-lock`; prompts and the trust gate fail closed without a terminal |
| A web page or another tab writes a credential | the variable write is a console write: session, write token, `X-Requested-With`, JSON, the gateway's own `Origin`, `Sec-Fetch-Site` same-origin; refused for a workspace with an unreviewed change |
| A console session is not you at your terminal | a session can be opened by anything that holds the gateway token, which every MCP client config holds; so the console writes a name only for a selected route, and only when every route of the catalog uses it in a value slot (a header other than a routing header, `requiredEnv`, an `env` value, a URL path or query, a tool default, a checked bundle `user_config` value) that no location or program name (a `requiredEnv` name, an `env`, `user_config` or tool argument key with a word such as `URL`, `HOST`, `PATH` or `COMMAND`) governs; never the command or any argument, `cwd`, a key or a URL's scheme or host |
| A credential write plants a dangerous variable | only names the workspace's selected servers use, in value slots; a deny-list for names that change how programs start or where they read settings (`gojo run` exports every stored value), checked on both the gateway and gojo side; values 1 to 8192 characters without control characters, U+2028, U+2029, lone surrogates or `${` |
| A write locks a workspace out of its own trust | the trust check hides stored values of 4 or more characters, and the store is shared by every workspace, so just before writing gojo recomputes, with the proposed store, the check of this workspace (which must stay trusted) and of every other registered workspace it can read without the network (whose check must not move), and refuses otherwise (`409 trust_surface_change`) |
| A credential value leaks | write-only: no answer, log line, job record or error carries a value; the gateway never logs the request body, gojo's stderr during a change, the nonce or the digests, and removes the submitted values (4 or more characters) from that request's answers, and the stored ones from every later answer until it stops (memory only, the newest 256; a refused change or one with an unknown outcome stays request-scoped); gojo adds the incoming values to its scrub list before it prints anything; the browser keeps the value only in the password field, never in storage or the address; restart checks compare HMAC digests under a fresh nonce, and the digests never leave the gateway |
| A reply confirms a guessed stored value | every answer has stored values replaced with `<redacted>`, so an answer that repeated a string the client chose (a workspace name in the path, a variable name, a client id) would show `<redacted>` exactly when the guess matched a stored value; error messages, job documents and log lines name only the workspaces, servers, variables and clients gojo knows, and use fixed text otherwise (a Refresh of an unregistered workspace gets `404 not_found` and starts no job) |
| A changed value takes effect unnoticed | nothing applies until you run `gojo mcp restart`; the page shows which names need it |
| Saving a guess reveals the running value | a name set in the console, or cleared while the gateway still holds it, shows "restart needed" until the gateway restarts, whatever was saved; digests only judge changes made outside the console |
| A value still steers a server | residual: within the value slots a console value can still change a header (for example an Authorization header), a URL path or query, or a value that itself carries a host under a name with no location word, such as a database connection string under the `MDB_MCP_CONNECTION_STRING` key of a MongoDB bundle, which points the server at another server after the next `gojo mcp restart`; "restart needed" shows the change before it takes effect. A name written as one word (`JIRAURL`) is not split into words, so the word test misses it; a variable named like a location (`OLLAMA_HOST`) used only inside a header value, and the value of a header whose name is a location (`X-Callback-Url`), stay settable, since header names are never tested |
| The console stops the gateway it runs on | the sync step always runs with `--no-mcp`; client switches do not change the routes the gateway serves |
| Writes without a session | every API write needs a session and its write token; `/__control/*` and `/__shutdown` accept only the Bearer token, never a cookie; no console while client auth is off |
| Exhaustion, racing changes | body and response caps, writes per minute, one change at a time across all workspaces, one Refresh at a time, two reading gojo processes, 8 sessions, 20 jobs |
| Changed or stale console files | every file is checked against `build-info.json` at start and served from memory; a mismatch turns the console off |
| Cookies are not separated by port | residual risk: the browser sends `gojo_console` to any `127.0.0.1` server you visit. Another local user who runs a server you open could capture a session. A stolen cookie gives read access to console data, docs and artifacts, no writes: the write token is never served for a cookie. The cookie holds a random id, never the gateway token; sessions end after 30 idle minutes or 8 hours, on logout and on restart |
| The sign-in code on a command line | residual risk: the browser opener's command line briefly contains a one-time login code; whoever redeems that code first gets the console session, and a console sign-in includes write access. Artifacts and docs sign-ins are read-only. The code is single use, expires after 60 seconds and is normally spent within a second |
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
| "Restart needed" next to a variable | The gateway still runs with the old value: `gojo mcp restart`. |
| "this workspace changed since it was trusted" or "was never trusted on this machine" (`untrusted_workspace`) when saving a variable | In a terminal, run `gojo sync` and accept the change (or review it with `gojo trust --show`, then run `gojo trust`), then save again. **Refresh** in the console does not fix this. |
| A variable is marked **terminal only**, with "The console cannot store NAME here: ..." | The sentence gives the reason (see [Variables](#variables)): "no selected server of this workspace uses it", "the catalog uses it where a value could change what runs or where requests and tokens go, so only the terminal can set it", or "the bundle file of SERVER is not on this machine yet, so the console cannot check where the value goes". Run the command it shows, `gojo add-mcp <route>`, in a terminal. |
| "Run gojo mcp bundle sync in a terminal to fetch this server's bundle, then reload." | The bundle's `.mcpb` file is not on this machine (`bundle_unknown`). Run `gojo mcp bundle sync` in a terminal and reload the page; the row becomes editable once gojo can read the bundle's manifest. **Refresh** does not fetch bundles. |
| A required variable is listed as missing but has no row | The name is on the console's deny-list. Store it in a terminal with `gojo add-mcp <route>`. |
| "storing NAME would change ... trust check" or "clearing NAME would change ..." (`trust_surface_change`) | The value also appears, possibly inside a longer text, in the trusted files of the workspaces the message names. In a terminal, set it with `gojo add-mcp <route>` (or delete the name from `~/.gojo.json` in an editor), then review and record trust for that workspace (`gojo trust --show --workspace <dir>`, then `gojo trust --workspace <dir>`). |
| `denied_variable` | The console never stores that name. Store it in a terminal with `gojo add-mcp <route>`. |
| "This tab is read-only. Run gojo console open to make changes, ..." above the variables | `gojo console open`; the tab it opens can store values. `gojo add-mcp <name>` in a terminal works too. |
| "This gateway cannot store variables from the console. ..." | The gateway predates variable editing: `gojo mcp restart`. |
| "Variables can be changed only for the workspace this gateway serves." | Open the served workspace, or store the values with `gojo add-mcp <name>` in that workspace. |
