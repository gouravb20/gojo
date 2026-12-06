---
name: gojo-doctor
description: Read gojo doctor output in a gojo workspace and sort the fixes into what an agent may do safely and what needs the user (lock updates, credentials, tracked state). Use when gojo doctor fails, warns, or something about the workspace feels off. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: doctor

Works only inside a gojo workspace; stop if `gojo status --json` fails (needs
gojo 0.11.0+).

## Run it

`gojo doctor --json` -> `{ok, failures, warnings, skipped,
strict:{enabled, warnings}, checks[{level, text}]}`; exit code 1 when a check
fails, and also when `--strict` (or `GOJO_STRICT=1`) is on and actionable
warnings exist. Levels: `ok`, `warn` (advisory), `fail`, and `skip`
(informational; `--offline` prints `SKIP ... (offline)` rows). A `skip` row is
never a failure and never fails strict.
<!-- pending: items 4 and 5 (skipped/strict fields) -->

## Sort every failing or warning row

**Safe for the agent** (reproducible, local, no shared state changes):
- CLAUDE.md block or hooks missing/stale -> `gojo agents-md`, `gojo hooks install`
- Stale or vanished worktrees -> `gojo worktree prune` (never `--force`)
- Missing layout, ignore rules or materialized skills -> `gojo sync --no-plugins --no-mcp`
  **only when `domain.lock.json` exists** and the row is not about the lock
  (sync without `--update-lock` reproduces the locked state)
- A connector not configured -> hand to `gojo-mcp`

**Needs the user** (say what and why, give the command, wait):
- `domain lock is stale`, `domain.json changed`, any `lock ...` row ->
  `gojo sync --update-lock` rewrites shared state
- Credentials, tokens, SSH access
- `ignored path(s) are still tracked` -> `git rm --cached ...` changes history
- Uncommitted or unpushed `wiki`, `artifacts`, `tasks` repositories
- `.claude-home` shims, profile changes, anything that rewrites `domain.json`
- Repositories that moved: `gojo repo update` (fast-forward only)

## Report

Give one short list: fixed (what you ran), needs the user (command + reason),
unchanged warnings. Re-run `gojo doctor --json` after fixes and quote the new
`failures` count. Do not edit `domain.lock.json` by hand.
