# Security

Gojo runs code and handles credentials on your machine, so treat a workspace
and its profiles as code you review before running.

## Reporting

Please report vulnerabilities privately: open a draft security advisory on
GitHub (Security → Advisories → New draft) rather than a public issue.

## Threat model (summary)

- **Workspaces and profiles are trust roots.** `domain.json`, a workspace-sourced
  profile, its hooks, its environment checks and APM plugins run with your user
  privileges. Review them like any script. Gojo refuses path escapes and
  symlinked destinations; it does not currently gate shared profiles behind a
  trust prompt, so only sync workspaces and profiles you already trust.
- **Local MCP gateway.** The gateway binds loopback by default (a non-loopback
  `GOJO_MCP_HOST` requires `GOJO_MCP_ALLOW_REMOTE=1` and forces Bearer auth),
  rejects foreign `Host` and any `Origin` header (DNS-rebinding defense), and
  caps request bodies at 4 MiB. Shutdown requires a per-install Bearer token read from
  `<state>/gateway/token` (mode 0600). Client Bearer auth is off by default;
  enable it with `GOJO_MCP_REQUIRE_TOKEN=1` where your clients support headers.
  Sessions are route-scoped, so a session id cannot be replayed against
  another route.
- **Credential scoping.** Each MCP server receives only the credentials its
  route declares, in a scrubbed, allowlisted child environment. Dotenv loading
  can be disabled with `--no-env-file`. Credentials are never written into
  client config files in the workspace.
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
  authorization headers across origins.
- **Secrets on disk.** The credential store is created atomically with mode
  `0600`. The gateway does not keep a second copy. Shared-file
  read-modify-write (`install/.env`, `domain.json`, `domain.lock.json`,
  `mcp-catalog.json`, secrets and settings) is cross-process locked with
  dead-owner reclaim and timeout, so concurrent gojo writers cannot lose
  updates or corrupt these files. Domain-lock writes also revalidate the
  domain and previous lock inside the critical section and fail rather than
  overwrite a concurrent change. OS keychain storage is planned.
- **Git.** Main clones are read-only to agents; writes happen in task
  worktrees. `gojo publish` stages new changes from an allowlisted file set,
  keeps pre-existing tracked files in the published tree, and scans planned
  and already-tracked content (including index blobs) for secrets,
  refuses credential-bearing URLs (masked in output), symlinks and files over
  10 MiB, never writes generated files through symlinks or symlinked parent
  directories, never force-pushes, never pushes tags and never pushes child
  repositories.
