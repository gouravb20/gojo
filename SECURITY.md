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
  symlinked destinations, and asks for trust before running a shared profile's
  code.
- **Local MCP gateway.** The gateway binds loopback only, rejects foreign
  `Host` and any `Origin` header (DNS-rebinding defense), and gates shutdown on
  a per-install token. Enable a client bearer token with
  `GOJO_MCP_REQUIRE_TOKEN=1` where your clients support headers.
- **Credential scoping.** Each MCP server receives only the credentials its
  route declares, in a scrubbed environment. Credentials are never written into
  client config files in the workspace.
- **Supply chain.** MCP bundles must be SHA-256 pinned; `mcp-remote` is pinned
  to an exact version. Redirects never carry authorization headers across
  origins.
- **Secrets on disk.** The credential store is created atomically with mode
  `0600`. The gateway does not keep a second copy. OS keychain storage is
  planned.
- **Git.** Main clones are read-only to agents; writes happen in task
  worktrees. `gojo publish` never force-pushes, never pushes tags and never
  pushes child repositories, and refuses URLs containing credentials.
