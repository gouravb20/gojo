# Security

Gojo runs code and handles credentials on your machine, so treat a workspace
and its profiles as code you review before running.

## Reporting

Please report vulnerabilities privately: open a draft security advisory on
GitHub (Security → Advisories → New draft) rather than a public issue.

## How to read this document

This document describes what the current release does. It is checked against
the source when it changes, and a release that changes a default also changes
this file and the [CHANGELOG](CHANGELOG.md). Where a protection is not on by
default, it says so; nothing here promises a hardening that has not shipped.

Terms used below:

| Term | Meaning |
|---|---|
| workspace | the directory that holds `domain.json`, its `repos/`, `.worktrees/`, `.gojo/` and `.claude/` |
| gojo home | `~/gojo` (`GOJO_WORKSPACE_HOME`, or `defaultGojoHome` in the settings) |
| organization folder | `<gojo home>/<organization>`, which holds the workspaces of one organization and its artifacts clone |
| config home | `~/.gojo` (`GOJO_CONFIG_HOME`) |
| state dir | `~/.local/share/gojo` (`GOJO_STATE_DIR`) |
| credential store | `~/.gojo.json` (`GOJO_SECRETS_FILE`), mode 0600 |
| Claude home | `~/.claude` (`CLAUDE_CONFIG_DIR`) |

Each write below carries one of these labels:

- **Default**: happens in the normal flow of the command named, with no extra flag.
- **Consent**: happens only after you answer yes on a terminal, or pass the flag named. `-y` never counts as consent for tool installs, SSH keys or trust.
- **Command**: happens only when you run the command that names it.
- **Declared**: happens only when the workspace or its environment declares the thing (plugins, tools, bundles) and it is trusted on this machine.

## Threat model (summary)

- **Workspaces and profiles are trust roots.** `domain.json`, a workspace-sourced
  profile, its hooks, its environment checks and tools, APM and Git plugins, MCP
  routes and bundles run with your user privileges. Review them like any
  script. Gojo refuses path escapes and symlinked destinations. It also keeps a
  per-machine trust record in `<state>/trust.json` (mode 0600): before a
  command runs shared content, gojo shows the list (`gojo trust --show`) and
  asks, fails closed without a terminal, and asks again when the list changes.
  Trust is never shared through Git and `-y` never grants it. The list covers
  profile checks and tools, repository `test` commands, APM and Git plugins, hook and Claude assets
  copied into `.claude/`, MCP routes, gateway hooks and bundles. Skill text
  is shown for information only: gojo cannot tell you whether instructions
  written for an agent are safe. Workspaces registered before the trust
  gate existed were trusted as they were on the first run after the upgrade.
  A workspace can be in **source mode** (`gojo trust --mode source`, kept in
  `<state>/trust-mode.json`, mode 0600): a change is then accepted without a
  question when every file that decides what runs (`domain.json`, the
  workspace profile, local assets, in-workspace catalogs) is byte-identical to
  the team branch on `origin`, freshly fetched, and the origin URL and branch are
  the ones the mode was set for. Uncommitted edits, local commits, ignored or
  untracked files in those paths, a `domain.local.json` addition, a `home`
  profile, an unpinned Git profile or plugin, an unreachable remote and a
  damaged mode file all ask instead, and fail closed without a terminal.
  Source mode moves the decision to whoever can merge into that branch:
  it is only as safe as the review there. `strict` mode, `gojo trust --mode
  strict`, asks for every change.
- **Local MCP gateway.** The gateway binds loopback by default (a non-loopback
  `GOJO_MCP_HOST` requires `GOJO_MCP_ALLOW_REMOTE=1` and forces Bearer auth),
  rejects foreign `Host` and any `Origin` header (DNS-rebinding defense; while
  the console below is on, its paths accept the gateway's own origin only),
  caps request bodies at 4 MiB, and closes the connection whenever it answers
  before reading a request's body, so a refused request cannot carry a second
  one past those checks. Shutdown and the control endpoints
  (`/__control/artifacts`, `/__control/console-login`) require a per-install
  Bearer token read from `<state>/gateway/token` (mode 0600), also while client
  auth is off, and never accept a cookie. **Client Bearer auth is on by
  default**: every route request must carry that same token, so a local process
  that can reach the loopback port but cannot read the 0600 token file cannot
  call the routes with the credentials the gateway holds. This protects against
  other users and unrelated processes that cannot read your files; it does not
  protect against anything running as you that can read the token file.
  `GOJO_MCP_REQUIRE_TOKEN=0` (also `false` or `no`) turns it off. Only those
  values and `1`, `true` and `yes` are accepted; anything else is reported as an
  error and the gateway does not start with auth off. A non-loopback gateway
  forces auth on and ignores the opt-out.
  `gojo doctor` and `gojo mcp status` show whether auth is on, and `gojo doctor`
  warns when it has been turned off. Sessions are route-scoped, so a session
  id cannot be replayed against another route.
- **Profile addresses (since 0.39.0).** The gateway serves one profile at a
  time, and gojo registers each route at
  `/profile/<profile>/mcp/<route>`. The segment keeps a client from reaching
  another profile's route of the same name by mistake after a workspace
  switch: a request for another profile, or for any profile while none is
  served, gets `409` with a fixed JSON-RPC message that names only the
  profile the gateway serves. The refusal depends only on the profile
  segment: it comes before any route lookup and reads the same whether the
  route exists or not. It is a consistency guard, not an access or identity
  boundary: the same Bearer token reaches every route at `/mcp/<route>` and
  `/<route>` too, whatever profile is served, and the refusal comes after the
  `Host`, `Origin` and token checks (`403` for an `Origin` header or a
  non-loopback `Host`, `401` for a missing or wrong token): with client auth
  on, an unauthenticated caller never learns the served profile's name. No
  gateway refusal repeats the requested profile segment, and one names a
  route only when it is a known route. Every route request is logged
  by its shape, whichever form it uses: a known route name, or the served
  profile's name when it matches, as is; any other segment as `<?>`; no query
  string. The refusal texts are fixed strings whose only variable part is the
  served profile's name.
  Residual: profiles from different sources (the workspace's, a bundled one,
  one in your home) can share a name, and then share an address. The
  gateway's fingerprint covers the profile's name and directory, so
  `gojo mcp up` in the other workspace restarts the gateway, but a
  machine-wide client that keeps an entry reaches whichever of them is
  running, without a refusal.
- **Gateway console (browser-facing).** The gateway also serves a local web
  console at `http://127.0.0.1:<port>/` ([reference](docs/reference/console.md)).
  It is off while client auth is off or the gateway is not on loopback.
  `gojo console open` and `gojo artifacts open` sign a browser in with a
  single-use code that expires after 60 seconds; the gateway token is never
  put in a URL, on a command line or in a browser cookie. The sign-in address
  refuses cross-site and same-site requests before it looks at the code, so a
  link on a web page can neither sign you in nor spend your code. The browser
  gets an `HttpOnly`, `SameSite=Strict` session cookie that holds a random id
  and lasts 8 hours (30 minutes idle); a gateway restart ends every session.
  The cookie opens the console, its API, the JSON at `/` and `/mcp`, and
  `/artifacts/`, never an MCP route, the manifest or a control endpoint. A
  console sign-in hands its tab a write token once, in the address fragment
  of the sign-in page; the gateway never serves it again, so a tab opened any
  other way is read-only. An artifacts sign-in gets no write token: it is
  read-only. Every write also needs `X-Requested-With`, a JSON body and an
  `Origin` equal to the gateway's own; the gateway answers no preflight.
  Pages carry a strict Content-Security-Policy (scripts and styles from the
  gateway only, no framing), and the console files are checked against their
  SHA-256 hashes at start. Every file, listing and error under `/artifacts`,
  of any type, is served with `Content-Security-Policy: sandbox` (an opaque
  origin) and `nosniff`, and without `Cross-Origin-Resource-Policy`; the
  page an old `?token=` link answers has no script and the console's stricter
  policy instead. Answers are built
  from allowlisted fields and scrubbed of the token, route credentials and
  every value in the credential store. A console write runs `gojo` as a child
  of the gateway with a fixed argument list, no shell, a non-secret
  environment and stdin closed: per-client MCP switches, client registration,
  an offline `gojo doctor`, and Refresh, which is
  `gojo sync --no-plugins --no-mcp --no-agents` and can clone and fetch
  repositories with your Git credentials. One change runs at a time. Since
  0.38.0 it can also set, replace or clear the values of the variables the
  serving workspace's MCP servers use, write-only (see "Console credential
  writes" below); 0.37.0 kept credentials in the terminal. It never installs,
  shows a credential value, changes the route selection or grants trust; the
  trust gate and every prompt fail closed. Residual risks:
  - Cookies by port: browsers do not separate cookies by port, so the console cookie is also
    sent to other `127.0.0.1` servers you open. A process of another local
    user listening there could take a session until its idle limit. A stolen
    cookie gives read access to console data and artifacts, no writes.
  - Sign-in code on a command line: the browser opener's command line briefly contains a one-time login code; whoever redeems that code first gets the console session, and a console sign-in includes write access. Artifacts sign-ins are read-only.
- **Credential scoping.** Each MCP server receives only the credentials its
  route declares, in a scrubbed, allowlisted child environment. Dotenv loading
  can be disabled with `--no-env-file`. Credentials are never written into
  client config files in the workspace. The one exception is the gateway
  Bearer token, which is written into user-level Cursor and Claude Desktop
  entries while client auth is on (the default; see below). Claude Code in the
  workspace gets a command that reads the token file when it connects, so
  `.mcp.json` never holds the token, and Codex names an environment variable.
- **Process supervision.** Stdio prewarm is off by default
  (`GOJO_MCP_PREWARM=1` opts in). Logs are redacted, mode 0600 and rotated at
  5 MiB with one backup. `gojo mcp down` performs a token-authenticated
  graceful shutdown (Bearer token from the 0600 `<state>/gateway/token`, sent
  to `/__shutdown`), then validates the JSON pidfile `{pid, started, token}`
  itself with a timing-safe token match before any listener-identity/SIGTERM
  fallback; pre-0.7 bare-integer pidfiles are not trusted. A recycled or
  foreign process is never stopped.
- **Supply chain.** MCP bundles must be SHA-256 pinned; an unpinned, corrupt or
  hash-mismatched bundle fails loudly and disables only its own route (HTTP
  503 with the reason) while others keep serving. Bundle source repositories
  are limited to `https` (no embedded credentials), `ssh`/scp-like (no
  password) and local `file` inputs (trusted-input warning); remote-helper
  transports, option-like values and credential query parameters are rejected.
  `mcp-remote` is pinned to an exact version. Redirects never carry
  authorization headers across origins. MCP bundles and the servers a route
  launches are not sandboxed; they run with your user privileges.
- **Secrets on disk.** The credential store is created atomically with mode
  `0600`. The gateway does not keep a second copy. Credentials are stored in
  that file in plain text; OS keychain storage is not implemented. Shared-file
  read-modify-write (`install/.env`, `domain.json`, `domain.lock.json`,
  `mcp-catalog.json`, secrets and settings) is cross-process locked with
  dead-owner reclaim and timeout, so concurrent gojo writers cannot lose
  updates or corrupt these files. Domain-lock writes also revalidate the
  domain and previous lock inside the critical section and fail rather than
  overwrite a concurrent change.
- **Agent guards are guards, not a sandbox.** The Claude Code hooks block edits
  inside read-only main clones, git writes there, and reads of the credential
  store and of the gateway token file: a file tool aimed at that path is
  denied, as is a Bash command that names it or runs the internal
  `mcp token` helper (Claude Code itself runs that helper out of band, not
  through a tool call). The `Monitor` tool gets the same checks as Bash. The
  Bash check reads the command line only; a script that writes files on its
  own is not inspected. In a workspace the guard also asks before a
  destructive command (`guards.destructive`: `ask`, `deny` or `off`); this
  catches mistakes and is not a security boundary. The hooks only protect sessions that load
  them: install them for the user scope to cover sessions started inside a
  main clone or task worktree (`gojo hooks install --scope user`).
- **Shared folders in the guard.** The guard also keeps an agent to the right place
  in the folders a team shares. In a docs session it allows only the shared
  context folder of the session's worktree and refuses Git writes there; doc files
  written into the product code are refused with the path to use instead. In the
  shared context folder it allows only Markdown, Mermaid, SVG and PNG, within the
  size limits; files of other types that Git already tracks stay editable. In a
  workspace whose `context.source` is `docs`, this holds only below `docs/repos/`.
  In the organization's artifacts clone it allows only the folder of
  the session's own workspace, and refuses writes to other folders, to the top of
  the clone and to `.git`, and Git writes. It checks the file tools and what it can
  read from a Bash or Monitor command line. It does not see what a script writes,
  a target built from a variable, an alias, the body of a here-document, or
  anything run through a PowerShell tool. It is a heuristic against mistakes, not
  access control.
- **Commands that push.** The guard asks you before an agent runs
  `gojo artifacts publish`, because that shares files with the organization without
  a review. Like the other checks it reads the command line only. It has no rule for
  `gojo finish --apply`, `gojo docs finish --apply` or `gojo publish --push`.
  gojo's skills tell an agent to ask first, which is an instruction and not a
  control. Whether an agent can run them without a question is decided by Claude
  Code's own permission rules, so do not allow them there if you want to be asked.
- **Team skills and shared docs are instructions.** At session start gojo lists the
  skills in the workspace's `.gojo/skills/` (names and descriptions) and shows the
  start of the shared `workspace.md`. The guard approves `gojo skills show <name>`
  for a listed team skill without asking you, so the text of that skill reaches the
  agent without a question. None of this waits for the trust prompt. The command
  only prints a regular file of at most 1 MiB; it follows no link and runs nothing,
  and what the agent does next goes through the usual permissions. Still, whoever
  can merge into the team branch can write instructions for every member's agent:
  review `.gojo/skills/` and the shared context folder like code. A skill with
  `disable-model-invocation: true` is neither listed nor approved.
- **Organization artifacts.** When the environment declares an artifacts repository,
  `gojo sync` clones it to `<organization folder>/artifacts` with your Git
  credentials, makes `artifacts/` in the workspace a link into it, and adds that
  one folder to `permissions.additionalDirectories` in the workspace's
  `.claude/settings.local.json`. Claude Code then treats the folder as part of the
  workspace, so edits there need no more approval than edits inside it. That is
  wider than the workspace itself: files there are one `gojo artifacts publish`
  away from everyone who can read the repository. `gojo sync --no-agents` does not
  add the entry, and gojo removes the one it added when the workspace stops using
  the repository. `gojo trust --show` names the repository for information; it is not
  part of what you trust, because gojo runs nothing from it.
  - Everyone who can read the repository can read every workspace's folder, and
    everything ever published in its history. Give a sensitive workspace a
    repository of its own (`gojo artifacts set`).
  - Its content comes from other people. gojo checks it out with
    `core.symlinks=false`, so a committed link becomes a small text file, serves it
    sandboxed on the gateway, and never runs it. The folders can hold agent files.
    `gojo artifacts publish` doesn't add or change a file in a `.claude` folder, but
    somebody can push one with Git, and `CLAUDE.md` is published like any file.
    Nobody reviews these, so treat what an agent reads there as text from a teammate.
  - `gojo artifacts publish` refuses what its secret scan finds, credential file
    names, symbolic links, nested repositories, files over the limit, new or changed
    files in a `.claude` folder and files that a Git filter such as Git LFS replaces. The scan knows common patterns; it does
    not read binary or UTF-16 files, and it does not recognise every secret or any
    customer data. A pushed file stays in the history.
  - To take a file out of the history, somebody has to rewrite the branch and
    force-push it. gojo then removes the unchanged file from each machine at its next
    update and does not publish it again. Unpublished changes on a machine hold that
    update back. A copy that somebody changed stays there, and `gojo artifacts
    publish` refuses it until it is deleted or saved under another name. Copies that
    `gojo artifacts take` kept in `.git/gojo-kept/` of the clone stay too. Replace a
    secret that was published; removing the file is not enough.
  - The claim of a folder in `.gojo-artifacts.json` prevents mix-ups. It is not
    access control.
- **Docs and scratch worktrees.** `gojo docs` works in a worktree of the workspace
  repository, and with `--scratch` in one of the product repository. `gojo docs
  finish --apply` commits only the shared context folder and checks file types and
  sizes; it does not scan the docs for secrets, so review the files the plan lists.
  A scratch worktree is a place where the agent may write and run code; it is not a
  sandbox. gojo sets its branch up so that a plain `git push` fails, and the guard
  refuses an agent's `git push` there. Neither stops a script, or you, from pushing
  with an explicit remote. `--cleanup` deletes a scratch worktree with everything in
  it, except when it holds docs that were not sent. `gojo docs finish --apply` also
  refuses to push a commit that touched a file outside the context folder, even when
  a later commit removed it.
- **Git.** Main clones are read-only to agents; writes happen in task
  worktrees. `gojo publish` stages new changes from an allowlisted file set,
  keeps pre-existing tracked files in the published tree, and scans planned
  and already-tracked content (including index blobs) for secrets,
  refuses credential-bearing URLs (masked in output), symlinks and files over
  10 MiB, never writes generated files through symlinks or symlinked parent
  directories, never force-pushes, never pushes tags and never pushes child
  repositories.

### Console credential writes

Since 0.38.0 a signed-in console tab can write to the credential store
([details](docs/reference/console.md#variables)). This reverses the 0.37.0
rule that credentials are entered only in a terminal. What guards it:

| Threat | Control |
|---|---|
| Whoever holds the gateway token signs a console in | `/__control/console-login` accepts the gateway token, which every MCP client config holds (Cursor and Claude Desktop keep it in their files). A console session is therefore not proof that you sit at your terminal, and the console writes only where a value is data: a placement rule (next rows) keeps the command and every argument, `cwd`, a URL's scheme or host, routing headers, and any value under a name that names a location or a program terminal-only |
| A web page, another site or another tab writes a credential | the same checks as every console write: a session cookie, the write token handed to one tab at sign-in, `X-Requested-With`, a JSON body, an `Origin` equal to the gateway's own, `Sec-Fetch-Site` same-origin; no preflight is answered |
| A workspace you have not reviewed gets credentials | the change is refused (`untrusted_workspace`) unless the workspace as it is now matches what this machine already trusts; the console never prompts and never records new trust, and its Refresh does not trust either: you accept the change in a terminal (`gojo sync`, or `gojo trust --show` then `gojo trust`) |
| A credential goes to a route the workspace's trust does not cover | trust covers only the routes the workspace selects, so only names a selected route uses can be written; the variables of unselected routes are shown read-only, and `gojo add-mcp <route>` in a terminal selects the route under the normal trust check |
| A write changes what a server runs or where it connects | a name is writable only when every reference to it, in every route of the catalog (selected or not), is in a value slot: `requiredEnv`, a header value other than the routing headers (`Host`, `Forwarded`, `X-Forwarded-*`, `X-Original-*` and the like), an `env` value under an allowed key, a URL's path or query after its host, a `tool_defaults` argument value, or a bundle `user_config` value whose bundle file is on this machine and whose manifest declares the key, as neither a file nor a directory, and puts it only into such `env` values (the manifest is read from the unpacked bundle or from the `.mcpb` file after its SHA-256 matches the catalog's pin). No argument is ever a value slot, whatever flag precedes it: on Windows `npx`, `npm`, `pnpm` and `yarn` are `.cmd` shims and the command line is parsed again. A slot is also terminal-only when the name that governs it (a `requiredEnv` name, an `env` key, a `user_config` key or a `tool_defaults` argument key) names a location or a program, compared word by word: `URL`, `HOST`, `ENDPOINT`, `SERVER`, `PATH`, `FILE`, `COMMAND`, `EXEC`, `CONFIG`, `PROXY`, `SUBDOMAIN` and similar anywhere, `BASE`, `ORIGIN`, `HOME`, `ROOT`, `SITE`, `INSTANCE` or `ACCOUNT` as the last word (`JIRA_URL`, `MCP_SHELL_COMMAND`, `OPENAI_API_BASE`), and `GOOGLE_APPLICATION_CREDENTIALS`. Any other reference, including one in a key, makes the row read-only (`unsafe_slot`, or `bundle_unknown` while a selected bundle's file is not on this machine, fixed by `gojo mcp bundle sync`) with the command for a terminal |
| A write plants a variable that changes other programs | never a name on the deny-list, even when a catalog declares it, in any letter case. It exists because `gojo run` exports every stored value into the commands it starts. It covers the shell and its start-up, prompt and history settings, terminals, editors, pagers and browsers; the C library's loader, allocator, locale and resolver settings (`LD_`, `DYLD_`, `GLIBC_`, `MALLOC_`, `GCONV_PATH`, `HOSTALIASES`, ...); the options and search paths of Node, Python, Perl, Ruby, Java, .NET, Go, Rust, Deno, Bun and Electron and their package managers and build tools (including `COREHOST_`, `RUSTUP_`, `PIPX_`, `POETRY_`, `CONDA_`, Maven and Gradle); proxy, CA, OpenSSL and TLS key-log settings; files and services that hold other credentials or settings (`KUBECONFIG`, the AWS and Azure configuration, `CLOUDSDK_`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, the Docker host, context and TLS settings, GnuPG, Git Credential Manager, `SUDO_ASKPASS`, D-Bus); browser automation; Windows PowerShell; the tools gojo drives and gojo itself (`GIT_`, `SSH_`, `GOJO_`, `CLAUDE_`, `CODEX_`, `ANTHROPIC_`, `npm_config_`, `UV_`, `PIP_`); `XDG_` and `LC_` names; names ending in `_PROXY`, `_OPTS`, `_OPTIONS`, `_ASKPASS`, `_PAGER`, `_EDITOR`, `_BROWSER` or `_PRELOAD`; and the names the gateway passes through from your shell. The gateway and gojo both check the same list (`CONSOLE_ENV_DENY` in `src/core/credential-names.mjs`) |
| A malformed value breaks a file or a header | a value is a JSON string of 1 to 8192 characters, not whitespace only, with no control character (C0 including tab, DEL, C1), no U+2028 or U+2029, no lone surrogate and no `${`; at most 16 names and 64 KiB a request; both sides check and answer `invalid_value` |
| A write locks a workspace out, or changes what its trust covers | the trust check hides every stored value of 4 or more characters from the files it compares, and the store is shared by every workspace, so storing or clearing a value that appears in any workspace's files, even inside a longer text, would change that workspace's check. Under the store's lock, just before writing, gojo recomputes with the proposed store the check of this workspace, which must stay trusted, and of every other registered workspace it can read without the network, trusted or not, whose check must not move (a workspace whose Git environment is not on this machine is skipped). A write that fails either is refused (`409 trust_surface_change`), naming the variables and workspaces, never a value; you store that value in a terminal and review trust there |
| A value leaks | values are write-only: no answer, log line, job record or error message carries one, and the browser only ever holds it in the password field. The gateway never logs the request body, a value, what it sends gojo, gojo's stderr during the change, the nonce or the digests; its one log line per successful change has names only. It also removes the submitted values (4 or more characters) from that request's answers; after a successful change it keeps removing the stored values from every later answer until it stops (in memory only, the newest 256), while the values of a refused change or of one with an unknown outcome (timeout, internal error) stay scoped to their request, so a session cannot make arbitrary text disappear from the console. gojo adds them to its scrub list before it prints anything. The value travels to gojo on stdin, never on a command line |
| A reply confirms a guessed stored value | the console replaces stored values with `<redacted>` in everything it returns, so a reply that repeated a string the client chose would show `<redacted>` exactly when the guess matched a stored value (0.37.0 did, for example the workspace name in `GET /_console/api/v1/workspaces/<guess>`). Error messages, job documents and log lines now name only the workspaces, servers, variables and clients gojo knows, and use fixed text otherwise; a Refresh of an unregistered workspace answers `404 not_found` and starts no job |
| A restart check leaks a value | to tell whether the gateway runs with the stored value, the gateway sends a fresh random nonce with each request, gojo answers with HMAC-SHA256 digests of the stored values under it, and the gateway compares them with its own; the digests are removed before the answer leaves the gateway |
| Saving a guess reveals the running value | a name set in the console, or cleared while the gateway still holds it, shows "restart needed" until the gateway restarts, whatever was saved; the digests judge only changes made outside the console |
| A change takes effect without you knowing | nothing is applied until you run `gojo mcp restart`; the page names the variables that need it |

Residual risks:

- Anything that can read the gateway token (any MCP client config, or a
  process running as you) can open a console session and write these
  credentials within the rules above. Inside a value slot a value still
  matters: it can replace an Authorization header or a URL's path or query,
  effective at the next `gojo mcp restart`.
- A value slot can still carry a host when no word of its name says so. A
  database connection string, such as the value a MongoDB bundle reads from
  its `MDB_MCP_CONNECTION_STRING` environment key, names the server it
  connects to, so a console write can point that MCP server at another
  server from the next restart. No stored secret leaks that way, since the
  string carries its own credentials, but the agent's queries and their
  results go to that server. Such variables stay settable from the console
  because required variables must be editable there; "restart needed" shows
  the change before it takes effect. (A `requiredEnv` name or `env` key with
  a location word, such as `MONGODB_URI`, is terminal-only.)
- The location and program word test splits names at `_`, `-`, `.` and case
  changes. A name written as one word (`JIRAURL`, `APIENDPOINT`) is not
  split, so the test does not recognise it.
- The word test reads the name that governs a slot, not the variable's own
  name, and never a header's name. A variable named like a location
  (`OLLAMA_HOST`) stays settable when the catalog uses it only inside a
  header value, and so does the value of a header whose name is a location
  (`X-Callback-Url: ${CB}`). Such a value can tell the server, or the
  service behind it, where to connect or call back from the next restart.
- The one-time sign-in code briefly on the browser opener's command line is
  the residual named in the console entry above.
- A value removed from the store outside the console while the gateway holds
  it is not flagged as needing a restart.
- The trust check replaces every stored value of 4 or more characters with the
  same placeholder. If someone with a console session stores a value first,
  and a later team-catalog edit replaces a literal that you also keep in the
  store (for example a host name you stored in a terminal) with that value,
  trust sees no change. The reverse order is refused: once such an edit has
  arrived, storing the value would change a workspace's trust check
  (`trust_surface_change`). The fix, a distinct placeholder for each value,
  changes every existing trust record and is deferred.
- That check skips a registered workspace whose Git environment is not on
  this machine yet. When it arrives, a stored value that appears in its
  files is hidden from its trust check like any other stored value.

## Writes outside the workspace

Gojo's job is to configure a machine for agents, so it writes in places a
normal CLI does not. This is the complete list, derived from the source of this
release. Paths use the default locations; the environment variables above move
them. Writes inside the workspace itself (`domain.json`, the lock, `.gojo/`,
`.claude/`, `.worktrees/`, `.mcp.json`, `.gitignore`, `.git/info/exclude`,
`repos/`, the wiki, artifacts and tasks folders and the Git metadata of the
workspace and its declared repositories) are the product's purpose and are not
repeated here.

### Gojo's own config and credentials

| Path | Contents | Label | Notes |
|---|---|---|---|
| `~/.gojo/settings.json` | workspace registry, default workspace and environment, gojo home, username, trust-migration flags | Default (`new`, `init`, `clone`, `setup`, `workspaces`, `settings`, `branch`) | atomic replace under a lock; no credentials; created with the process umask |
| `~/.gojo/profiles/<name>/` | environments you create or extend: `gojo.json`, `mcp-catalog.json`, `bundles/*.mcpb`, `plugins.json` | Command (`gojo profile create`, `gojo mcp bundle add`, `gojo mcp move` when the active environment lives here) | never overwrites an existing destination on `profile create` |
| `~/.gojo/cache/profiles/<commit>/` | immutable cache of a Git-backed profile | Declared (a profile with a Git source) | keyed by commit, plus the folder when the profile is in one; replaced only when incomplete |
| `~/gojo/.incoming/<name>-<random>/` | a clone in progress | Default (`gojo clone` without a directory) | moved to `<organization folder>/<name>` when it is complete; removed when the clone stops |
| `~/gojo/<organization>/artifacts/`, `~/gojo/<organization>/.artifacts*` | the clone of the organization's artifacts repository, its lock, and a clone in progress | Declared (`artifacts` in the environment's `gojo.json`), by `gojo sync` | only the folders of this machine's workspaces and those added with `gojo artifacts browse` are checked out; `.git/gojo-workspaces.json` in it says which workspace has which folder; updated only while it has no unpublished changes |
| `~/.gojo.json` | credential values you enter or import | Default when you answer a credential prompt; Command (`add-mcp`, `mcp use`, `mcp import`, `mcp move`, `init-profile`, and **Set**, **Replace** or **Clear** in the console's MCP servers page) | mode 0600, atomic, locked; no backup copy; values are never printed or written to `domain.json` |
| `~/gojo/tasks/` | legacy user-tier task files | Command (`gojo task ... --scope user`) | mode 0600 files; the gojo home may be moved with `defaultGojoHome` |

### State directory (`~/.local/share/gojo/`)

| Path | Contents | Label | Notes |
|---|---|---|---|
| `trust-mode.json` | per workspace: `strict` or `source`, the origin URL and team branch a source mode was set for, the last accepted commit | Default when you run `gojo trust --mode ...` | mode 0600; atomic replace; a damaged, symlinked, foreign or group-writable file reads as strict |
| `trust.json` (+ `trust.json.lock/`, `trust.json.corrupt-<time>-<pid>`) | the per-machine trust record | Default when you accept trust (`gojo trust`, `--trust`, a yes at the prompt, `gojo new`) | mode 0600; a corrupt or symlinked store is moved aside, never followed |
| `gateway/engine.py` | gojo's copy of the MCP gateway engine | Default on any `gojo mcp` command and on a sync that reconciles MCP | refreshed when it differs from the packaged engine |
| `gateway/token` | the per-install gateway Bearer token | Default when the gateway first starts, when client registration runs with auth on, or when a token is first needed | mode 0600; created atomically; read with no-follow; deleting it and running `gojo mcp restart` rotates the token |
| `gateway/console-bridge.json` | how the gateway runs gojo for the console: the Node and gojo paths, the allowlisted non-secret environment (proxy settings included), the state directory and the gojo version | Default on every gateway start where the engine supports it | mode 0600; written to a temporary file and renamed; passed to the engine as a path, never on its command line; the engine refuses a link, a foreign owner or any group or other permission |
| `mcp/logs/custom-mcps.log` (+ `.1`), `custom-mcps.pid` | redacted gateway log and JSON pidfile | Default while the gateway runs | mode 0600; log rotates at 5 MiB with one backup |
| `mcp/manifest.json` | names of the routes the gateway serves and which variables they need, the workspace name and the per-client choices, never values | Default on every client registration pass when a catalog exists | mode 0600 |
| `workspace-names.json` | the names of workspaces that are being made right now, each with the process id and host name | `gojo new`, `gojo clone` and `gojo init` | a name is dropped when its command ends; the file is removed when no name is left |
| `mcp/artifacts.json` | which folders the gateway may serve: the artifacts folder of each workspace, the organizations' artifacts clones, and the docs folders for the Docs view | Default (every gateway start, and whenever a workspace, its artifacts or a docs session changes) | paths and file hashes, no content |
| `mcp/features.json` | this machine's artifacts choice: `{"artifacts": "enabled"}` or `"disabled"` | Command (`gojo artifacts up`, `gojo artifacts down`) | mode 0600; absent means the default |
| `mcp/credentials.state` | salted digest used to detect changed credentials | Default while the gateway is managed | mode 0600; holds no credential values |
| `mcp/.env` | legacy dotenv file for an engine build that still reads one | Default only for such a build, otherwise it is deleted | mode 0600 |
| `mcp/bundles/<sha256>/` | unpacked MCP Bundles | Declared (bundle routes) | one directory per bundle hash |
| `bundle-files/`, `bundle-sources/` | cache of `.mcpb` files and Git bundle-source checkouts | Declared (`bundleSources`), skipped by `--no-mcp` | old versions are never pruned |
| `plugins/sources/`, `plugins/staged/` | checkouts and staging copies of Git plugins | Declared (Git plugins) | removed and recreated per run |
| `backups/<label>-<time>-<id>/` | copies of skills, assets and trees that gojo replaced | Default when it replaces a differing managed copy | never deleted by gojo |
| `ssh-config-backups/` | one-time copy of an SSH config file before an exclusive-pin edit | Consent (see SSH) | outside `~/.ssh` so an `Include` glob cannot read it |
| `shims/sudo` | pass-through `sudo` for root without sudo | Consent (tool installs, only as root with no `sudo`) | mode 0755 |
| `hook-errors.log` | event, tool and error message of a failed hook; never the hook input | Default, only when a hook errors | mode 0600; last 200 lines kept |
| `guard-blocks/<hash>.jsonl` | one line per guard denial in a workspace: time, tool name and a fixed category, read by `gojo metrics`. The file name is a hash of the workspace's real path; no path, command or reason is stored | Default, only when the PreToolUse guard denies a call | mode 0600; newest 1000 entries kept; never sent anywhere |
| `heal-sessions/<hash>.<started\|edited\|asked>` | empty marker files, so the heal check is asked once per session. The file name is a hash of the session id; no id, path or content is stored | Default, only in a workspace with a heal folder | mode 0600; removed after 30 days; never sent anywhere |
| `herdr/mapping.json`, `herdr/locks/` | ids of herdr spaces and tabs gojo created | Command (`gojo herdr sync|open`) | gojo never adopts objects it did not create |
| `orca-serve.pid`, `orca-serve.log` | Orca server process record | Command (`gojo orca start`) | |

A temporary directory (`gojo-install-*` or `gojo-check-fix-*` under the system
temp directory) is used as the working directory of an install or a check fix
and removed afterwards.

### Tool installs and machine changes

| What | Label | Notes |
|---|---|---|
| The `install` command of a tool the environment or workspace declares in `tools` (for example `brew install`, `apt-get` through `sudo`, or a vendor `curl ... \| bash` installer) | Consent: a yes on a terminal (default no) or `gojo setup --install-tools` | gojo runs only the command declared for this platform, as an argument array in a scratch directory, and only after the workspace is trusted. Where it writes (`/usr/local/bin`, `~/.local/bin`, `/etc/apt/...`, package manager state) is up to the declared command; review it in `gojo trust --show`. Without a terminal and without the flag, the commands are printed, not run |
| The `fix` command of a failed environment check | Consent, as above | part of the trust review, so editing it asks again |
| A repository's declared `test` command (`domain.json`), run through a shell in the task worktree | Command (`gojo finish --apply`) and declared | runs only when this machine's trust record holds exactly that command for that repository; a new or changed command stops `--apply` before any test runs and says to run `gojo trust --show` and `gojo trust`. Finish never prompts and has no `--trust` flag. Each command has a limit of 120 seconds or its `testTimeoutSeconds` |
| `~/.profile` and `~/.bashrc`: one marked block that puts `~/.local/bin` on `PATH` | Consent (Linux only; when a declared tool lives only in `~/.local/bin` and a new login shell would not find it) | appended once, never rewritten; without consent gojo prints the line instead |
| `brew install herdr` and `brew install --cask stablyai/orca/orca` | Command (`gojo herdr install`, `gojo orca install`, macOS only) | never run by `setup` or `sync` |
| `gojo shell-init` | Command | prints a shell function; it writes nothing, you place it in your shell profile |

gojo never writes `~/.gitconfig` or any global Git setting and never sets a Git
identity.

### SSH

| Path | Label | Notes |
|---|---|---|
| `~/.ssh/` (created if missing) | Consent (before a key is generated or a host key added) | mode 0700 |
| `~/.ssh/id_ed25519_github`, `~/.ssh/id_rsa_azure_devops`, `~/.ssh/id_<type>` and their `.pub` | Consent: a yes on a terminal, or `--create-ssh-key` | only when no suitable key already exists; `ssh-keygen` runs on your terminal so you set the passphrase; gojo never overwrites, moves or deletes an existing key and never runs `ssh-add` (it prints the command) |
| `~/.ssh/config` (or the real file a symlinked config points to): one marked block per Git provider at the top | a yes on a terminal or `--create-ssh-key`; without a terminal gojo adds the entry only for a key that already exists; `-y` adds none | makes ssh offer GitHub and Azure DevOps only their own key; an existing block is never rewritten; the file keeps its mode; its original is copied once to `~/.ssh/config.gojo-backup`; written through a temporary file `config.gojo-<pid>.tmp` that is renamed into place |
| a line of `~/.ssh/config` or of a file it `Include`s that would offer another key to a pinned host | Consent: a yes on a terminal only | the offending `IdentityFile` line is commented out and a negated `Host` line is appended; the original is copied once to `<state>/ssh-config-backups/`; entries in `Match` blocks, `Host` lines that already negate, and conditional `Include`s are reported but never edited |
| `~/.ssh/known_hosts` | Consent: a yes on a terminal, or `--accept-host-keys` | appends the host keys fetched with `ssh-keyscan`, shown first with their SHA256 fingerprints; a host already present is left alone so a changed key stays an alarm; mode 0600 |

Checks and clones use non-interactive ssh (`BatchMode`) and never edit
`known_hosts` on their own. gojo does not touch `authorized_keys`.

### Claude, Cursor, Claude Desktop and Codex configuration

MCP client registration is **Default** for `gojo setup`, for `gojo mcp clients`,
for a sync that reconciles MCP, for `gojo add-mcp` and for `gojo mcp up`.
Skip it with `--no-mcp` where the command takes it (`gojo setup`, `gojo sync`)
or with `GOJO_MCP_SYNC_CLIENTS=0` in the environment. `gojo mcp clients` and
`gojo setup` create each file below, and its parent directory, when it is
missing, even if that client is not installed. It adds entries for the routes the workspace selects; it never
overwrites an entry that differs from the one it would write, it reports the
conflict instead, and it leaves unparseable, symlinked and tracked files alone.
Every entry points at `http://127.0.0.1:<port>/profile/<profile>/mcp/<route>`,
where `<profile>` is the profile the gateway serves. Claude Code entries use
`/mcp/<route>` instead when `GOJO_MCP_CLAUDE_CODE_URLS=mcp`, and the
deprecated `/<route>` when it is `legacy`; entries a profile's
`sync_clients` hook writes get the profile form whatever the variable says.
While a gateway older than 0.39.0 runs, every client gets `/mcp/<route>`. gojo counts an entry as its own when
it points at this gateway's host and port in any of the three forms, for any
profile name, and otherwise has exactly the shape gojo writes; it moves such
entries to the current address in place.

`gojo mcp disable <route> [--client ID]` (Command, also a client switch in the
gateway console) removes entries: only the named clients' entries for that
route, and only when the entry has exactly the shape gojo writes (at any of
its address forms). Any other entry with that name is kept and reported. The choice
is kept in the workspace's Git-ignored `domain.local.json`, and later
registration passes leave the route out of those clients until
`gojo mcp enable <route>` turns it back on.

| Path | What gojo writes | Notes |
|---|---|---|
| `~/.cursor/mcp.json` | `mcpServers.<route>` entries pointing at `http://127.0.0.1:<port>/profile/<profile>/mcp/<route>` | the file and `~/.cursor/` are created if missing; while client auth is on (the default) each entry also carries the gateway Bearer token in an `Authorization` header and the file is set to mode 0600 |
| Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows), `${XDG_CONFIG_HOME:-~/.config}/Claude/claude_desktop_config.json` (Linux) | `mcpServers.<route>` entries that run `npx -y mcp-remote@<pinned version> <url>` | skipped when the file says an organization policy disables local MCPs; while client auth is on the token is part of the `mcp-remote` arguments and the file is set to mode 0600. Claude Desktop, not gojo, downloads `mcp-remote` through `npx` when it launches the entry |
| `${CODEX_HOME:-~/.codex}/config.toml` | appended `[mcp_servers."<route>"]` tables with `url`; for a table gojo wrote whose address changes, only the value on its single `url` line is replaced (a round-trip parse must show nothing else changed), after a copy to `config.toml.bak` | existing bytes, comments and unrelated settings are preserved; a dotted key, an inline table or a second `url` line is a conflict and is not touched; needs Python 3.11+, otherwise Codex is skipped (its older entries stay and keep working); while client auth is on the table names the environment variable `GOJO_MCP_GATEWAY_TOKEN` (`bearer_token_env_var`), never the token; you export that variable yourself before launching Codex |
| `<workspace>/.mcp.json` (Claude Code) | route entries; while client auth is on each carries a `headersHelper` command that runs gojo's internal `mcp token` command with `--header-json`, `--token-file` and the absolute path of the token file and reads the token file at connect time. The command names a stable PATH `gojo` (and `node`) when one resolves to the same installation, otherwise the script path; on Windows it keeps the gojo script path (its PATH holds `gojo.cmd`, which Node cannot run) | inside the workspace, listed for completeness; never receives the token itself, only the command and the path of the token file. The helper accepts only an absolute path to a mode 0600 file you own |

Entries gojo wrote earlier are moved to the current auth setting in place: an
older tokenless entry gains the token when auth is on, and an entry that
carries a token loses it when auth is turned off. Only entries that match the
shape gojo itself writes are rewritten; any other entry is reported as a
conflict and kept.

Backups of these files: the gateway's own start-up sync (`gojo mcp up`) copies
the existing Cursor or Desktop JSON to `<file>.bak` before changing it, with
the same mode as the original, and so does registration (`gojo mcp clients`,
`gojo setup`, `gojo add-mcp`) when it rewrites an existing Cursor or Desktop
file to upgrade or downgrade entries gojo wrote earlier, or to remove one
(`gojo mcp disable <route>`). Registration copies Codex's `config.toml` to
`config.toml.bak` (same mode) whenever it changes a table gojo wrote in
place (its address, or the generated `bearer_token_env_var` line when client
auth is turned on or off), and writes nothing if that copy fails.
Registration that only adds new entries makes no backup,
and `.mcp.json` gets none. A Cursor or Desktop backup made while auth was on
contains the token; Codex's never does. Each switch between workspaces with
different profiles rewrites the machine-wide files again and overwrites
their one `.bak`.

`gojo mcp move` (Command) removes entries from your hand-made client configs:
`~/.claude.json` or `$CLAUDE_CONFIG_DIR/.claude.json` (Claude Code user scope),
`~/.cursor/mcp.json`, the Claude Desktop file and the Codex `config.toml`. It asks on a
terminal (`-y` accepts, and it never does this without a terminal), first
copies each file it edits to `<file>.gojo-<time>.bak`, and moves the
credential values into the credential store. `--from workspace` works on the
workspace's own client files instead of your user-scope ones. `gojo init-profile` only reads
these files. Narrowing the selection with `gojo mcp use` never removes entries gojo
registered earlier.

### Plugin, skill and hook files

| Path | Label | Notes |
|---|---|---|
| `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json`): gojo's `SessionStart`, `PreToolUse` and `Stop` hook entries | Consent: `gojo hooks install --scope user`, or a yes (the default) at the prompt `gojo setup` shows on a terminal (`-y` and non-terminal runs only print the command) | your other settings and hooks are kept; the previous file is copied to `settings.json.bak`; `gojo hooks uninstall --scope user` removes gojo's entries. The `PreToolUse` entry that `gojo hooks install` and `gojo sync` write matches `Edit|Write|MultiEdit|NotebookEdit|Read|Bash|Monitor`, and so does the plugin's. An install made before `Monitor` was added picks up the new matcher on its next `gojo sync` or `gojo hooks install`. The workspace scope (`<workspace>/.claude/settings.local.json`) is inside the workspace and is written by `gojo sync` unless `--no-agents` is used |
| `~/.claude/skills/<name>/` (`$CLAUDE_CONFIG_DIR/skills`) | Command: `gojo skills install` (the `gojo-setup` skill, or every skill with `--scope user`). Declared: APM and Git plugins the environment makes mandatory | a differing existing copy is backed up to `<state>/backups/` first; symlinked components are refused |
| `~/gojo/.claude/skills/` (the gojo home) | Command: `gojo skills install --scope directory` | same backup rule |
| The gojo Claude Code plugin (`/gojo:*`) | Consent: an interactive yes in `gojo setup`/`gojo sync`, or the explicit `--install-plugin` flag (`-y` alone never grants it); the workspace trust gate runs first | gojo runs Claude's own `claude plugin install gojo --marketplace gouravb20/gojo --scope user`, never `--yes`; Claude Code, not gojo, writes the plugin files. A failed or refused install leaves the standalone skills and hooks in place; a demonstrably deleted local gojo marketplace registration can be removed through Claude's CLI before one retry, while a live or different source is left untouched. The plugin carries the gojo skills and the same guard hooks. Its hooks run a bundled POSIX `sh` launcher that looks for gojo on PATH, in the usual install directories, or at `GOJO_BIN`; when gojo cannot be found it blocks guarded tools only inside a gojo workspace |
| Plugin detection | Default, read-only | `gojo sync`, `gojo hooks install` and `gojo skills install` run `claude plugin list --json` (5 second timeout) to see whether the gojo plugin is enabled for the directory. When it is, sync skips the bundled skills and the workspace hooks, `hooks install` skips, and `skills install` refuses, so nothing is installed twice. If the Claude CLI is present but cannot answer, `hooks install` and `skills install` stop without changing files, and `sync` warns and installs the standalone workspace hooks |

### APM (plugins and configuration)

Mandatory plugins and APM skills are **Declared**: they run in `gojo sync`,
`gojo setup` and `gojo plugins sync` when the environment or workspace declares
them, the workspace is trusted and the `apm` CLI is installed. `--no-plugins`
skips them. gojo does not write APM's configuration files itself; it runs the
`apm` CLI, which writes its own:

- `apm install <spec> -g -t claude` (with `--force` for a staged Git plugin)
  updates APM's global manifest and lock under `~/.apm/` and deploys the skill
  to `~/.claude/skills/<name>/`.
- `apm marketplace add <repo> --name <name> --ref <ref>` registers the
  marketplace APM names in its own configuration.
- `apm uninstall <path> -g --trust-lockfile` removes a stale local entry that
  gojo's earlier staging left in `~/.apm/apm.yml`. gojo reads that file to find
  them and only acts on paths under its own staging directory or the system
  temp directory.
- A skill deployed under another name (`aliasOf`) is copied and rewritten by
  gojo into `~/.claude/skills/<name>/`.
- Before a differing skill is replaced, gojo copies it to
  `<state>/backups/<name>-before-apm-<time>-<id>/`.

APM registry credentials (for example `~/.apm/config.json`) are yours to
create; gojo never writes them. Git plugin sources are staged under
`<state>/plugins/` as listed above.

### Processes gojo leaves running

`gojo mcp up`, and a sync in a workspace whose environment enables MCP, starts
the gateway as a background Python process on `127.0.0.1:3100` (**Default**
where MCP is enabled; the bundled `base` environment does not enable it).
It starts the MCP servers of the selected routes as child processes with their
declared credentials. Those processes are your user and can write anywhere you
can; gojo does not confine them. `gojo mcp down` stops only a process that
identifies as the gojo engine.

`gojo artifacts up` (**Command**) starts the same gateway for the artifacts
folder and the console alone when none runs: no MCP route, no credential and
no trust prompt, because it serves only a folder of the workspace read-only.
After `gojo artifacts up`, a `gojo mcp up` in a workspace that selects no
route keeps that gateway running instead of stopping it.

While a browser uses the console, the gateway starts `gojo` child processes:
at most two that read, and one change at a time (a client switch, client sync
or Refresh) across all workspaces. Each is stopped with its children after its
time limit (600 seconds for Refresh), and `gojo mcp down` or `gojo mcp
restart` stops them all. They run as your user with an allowlisted,
non-secret environment that includes your SSH agent socket, so a Refresh can
fetch and clone from your remotes. The gateway reads that environment from
`<state>/gateway/console-bridge.json` (mode 0600), not from its command line.
Known limit: a child killed with SIGKILL without a SIGTERM first leaves the
commands it started running until they finish.

### Writes to remote systems

The pushes are network writes rather than files, all **Command**. The fetches at the
end of the list only read:

- `gojo finish <task> --apply` pushes the task's recorded branch to `origin`
  and opens pull requests through `gh` or `az`. It never force-pushes.
- `gojo docs finish --apply` pushes the session's branch of the workspace repository
  to `origin` and opens one pull request into the team branch through `gh` or `az`.
  It never force-pushes, and never pushes a product repository.
- `gojo artifacts publish` commits this workspace's folder and pushes the commit
  straight to the declared branch of the organization's artifacts repository,
  without a pull request. It never force-pushes. Use branch policies on that
  repository if you need a review.
- `gojo publish --push` pushes the workspace branch. It never force-pushes,
  never pushes tags and never pushes child repositories.
- `gojo task save --push` and `gojo task land --push` push the tasks repository.
- `gojo clone`, `gojo sync` and `gojo repo update` fetch from your remotes, and
  so does Refresh in the gateway console (it runs `gojo sync`). `gojo docs` and
  `gojo docs finish` fetch the workspace repository.
- A Claude Code session start fetches in the background, at most every 30 minutes:
  the main clones of a workspace that follows origin, and the organization's
  artifacts. `gojo autoupdate on` does the same on a schedule.
  `GOJO_AUTO_UPDATE_MINUTES=0` turns the session-start fetch off.

### Backups gojo leaves behind

gojo does not prune any of the backups above. They hold whatever the replaced
file held, so a backup of a client config or settings file can contain a
Bearer token and a backup of a skill can contain whatever the skill contained.
Remove them yourself once you no longer need them:
`<file>.bak`, `<file>.gojo-<time>.bak`, `~/.ssh/config.gojo-backup`,
`<state>/ssh-config-backups/` and `<state>/backups/`.

## Defaults that are not hardened yet

So that nothing here is read as stronger than it is, these are the current
defaults:

- Gateway client authentication is on by default, but the token is a shared
  per-install secret stored in a 0600 file and written literally into the
  user-level Cursor and Claude Desktop configs. Any process running as you can
  read it. Opting out with `GOJO_MCP_REQUIRE_TOKEN=0` is possible for a
  loopback gateway and `gojo doctor` warns about it.
- Browser sessions for the console and the artifacts share one cookie that
  browsers send to every `127.0.0.1` port. It holds a random id, never the
  token, and a stolen one cannot write, but it can read console data and
  artifacts until the session ends. The one-time sign-in code is briefly on
  the browser opener's command line (see the console entry in the threat
  model).
- Credentials live in a plain-text file with mode 0600. There is no keychain
  integration.
- The trust prompt covers the entry kinds listed in the threat model; it is a
  review aid, not a verification of what the declared commands do.
- Agent hooks are guards, not a sandbox, and protect only sessions that load them.
  The guard denies an agent's `gojo trust` (except `--show`, `--revoke` and
  `--mode strict`), `--trust`, `--mode source` and `GOJO_TRUST=`, but a user can still
  accept a malicious change by running `gojo trust` without reading
  `gojo trust --show`.
- MCP servers and bundles are not sandboxed.
- The guard does not ask before gojo's own commands that push; see "Commands that
  push" in the threat model.
- `gojo docs finish --apply` does not scan the docs for secrets.
- All workspaces of an organization share one artifacts repository, without access
  control per folder.
- Backups are not pruned.
