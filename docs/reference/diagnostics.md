# Strict mode and offline doctor

Two switches for scripts and CI: `--strict` turns actionable warnings into a
failing exit code, and `gojo doctor --offline` checks the workspace without the
network. The quickstart is in the [README](../../README.md); every reference
page is listed in the [index](index.md).

## Strict mode

`--strict` is accepted by `gojo new`, `gojo setup`, `gojo sync` and
`gojo doctor`; any other command rejects it. Setting `GOJO_STRICT=1` has the
same effect. `GOJO_STRICT=0` and an empty value mean off, and any other value
is an error that stops the command before it starts any work.

```bash
gojo sync --strict
GOJO_STRICT=1 gojo doctor
```

The command does all of its safe work first. If an actionable warning was
printed, it then exits 1 and writes one summary to stderr that starts with
`strict:`, followed by the first warnings (code and first line) and a count of
the rest. A hard failure keeps its own exit code and message; strict mode never
replaces it. Provenance notices about local files or local Git sources are
informational and do not count. Environment checks that print as notes still
count as actionable.

## `gojo doctor --offline`

`gojo doctor --offline` runs only the local checks (`--offline` is valid for
`doctor` only).

- Every declared SSH host is listed as `SKIP SSH <host> (offline)`, and `ssh`
  is never run.
- A Git profile counts only when its locked commit is already in the profile
  cache. Otherwise doctor prints a `SKIP` row for the profile plus a `FAIL`
  that says to run `gojo setup` online, and stops there, because every other
  check needs the profile.

## Stale Claude Code token helper

`gojo doctor` warns when a Claude Code `.mcp.json` entry for the gojo gateway
carries a generated `headersHelper` command whose gojo script path no longer
exists, as can happen after a Homebrew upgrade removes the old version. The
warning names the entry and the missing script and says to run `gojo mcp
clients` or `gojo sync` to regenerate it. Doctor inspects the command text and
never runs the helper; a helper not in the shape gojo generates is not checked.
The check is local, so it also runs under `gojo doctor --offline`. Under
`--strict` this is an actionable warning.

## JSON output

`gojo doctor --json` prints `{ok, failures, warnings, skipped, checks, strict}`
where `checks` is a list of `{level, text}` rows (`ok`, `fail`, `warn` or
`skip`) and `strict` is `{enabled, warnings}`. With `--strict`, `ok` is false
when `strict.warnings` is above zero.
