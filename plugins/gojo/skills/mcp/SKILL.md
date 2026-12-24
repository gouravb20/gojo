---
name: mcp
disable-model-invocation: true
description: Diagnose and fix a missing or failing MCP connector in a gojo workspace - list what is missing, check the handshake, register a needed connector without starting the gateway. The user types credentials; the agent never sees them. Use when a connector is missing, unauthorized or failing. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: MCP connectors

Works only inside a gojo workspace; `gojo status --json` first, stop if it fails
(needs gojo 0.11.0+).

## Diagnose (read-only)

1. `gojo mcps missing` (add `--json` for parsing): connectors this workspace
   needs but this machine has not configured, with the variables they lack.
2. `gojo mcp check [name...]`: runs the MCP initialize handshake for the named
   (or all manifest) routes. `gojo mcp status` shows whether the gateway is up.
3. `gojo mcp logs` for a failing route. Read errors, never paste secrets back.

## Fix

- **Not needed yet:** `gojo add-mcp <name> --no-start` marks it needed and
  prompts for its credentials. It prompts the **user** in their terminal. Tell
  them to run it (`! gojo add-mcp <name> --no-start` in this session) and wait.
  Never ask them to paste a credential to you, never pass one on a command line,
  never read `~/.gojo.json`, never run `gojo env --export`.
- **Needed but unconfigured:** same command; the user supplies the values.
  With gojo 0.38.0 or later the user can also enter them in the gateway
  console (`gojo console open`, MCP servers page, for the workspace the
  gateway serves) and then run `gojo mcp restart`; a row the page cannot
  edit shows the terminal command instead. The page never shows a value
  back; the same rules apply: you never see or handle it.
- **Registered in the client but not working:** `gojo mcp clients` re-registers
  the declared connectors in Claude Code, Cursor and Claude Desktop without
  starting the gateway.
- **Machine selection:** `gojo mcp use` chooses which declared connectors this
  machine enables.

## Rules

- Do not start, stop or restart the gateway (`gojo mcp up|down|restart`) unless
  the user asks; `--no-start` exists for that reason.
- After a fix, verify with `gojo mcp check <name>` and report the result.
