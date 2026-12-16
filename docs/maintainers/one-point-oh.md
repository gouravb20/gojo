# What 1.0 means: written criteria

1.0 is a compatibility commitment. Until it, a minor release may rename or
remove a command, flag or config key (see [deprecations](../deprecations.md)).
From 1.0, members and teams can pin to a major version and expect their
scripts, workspaces and locks to keep working. This page lists what must be
true first. A criterion is met only when its evidence exists in the
repository; none of these is satisfied by intent.

The numeric thresholds below are the maintainers' starting proposals. Change
them in a pull request that explains why, not by quietly skipping them.

## 1. Frozen command surface

**Commitment.** From 1.0 every command, flag, exit code and `--json` output
shape in the stable groups of `gojo --help` (Get started, Daily work, MCP
servers, Agents, Workspace and machine) changes only by the
[deprecation policy](../deprecations.md): at least one minor release of
warning, a CHANGELOG entry under Deprecated, then Removed.

**Required before 1.0**

- Every command in the Experimental and Internal groups is decided: promoted
  into the stable surface, kept Experimental on purpose and documented as
  outside the commitment, or removed. The legacy `gojo task` command is
  removed first (target 0.40.0).
- The `--json` shapes that agents and scripts read are written down with a
  `schema` field and listed in the command reference: `gojo status`,
  `gojo doctor`, `gojo start`, `gojo finish` (plan, apply and cleanup),
  `gojo worktree list`, `gojo mcps` and `gojo repo list`.
- A release-gate check compares the command registry and those shapes with a
  committed snapshot, so an accidental change fails the build. `docs/cli.md`
  is generated and checked today; the snapshot of flags and JSON shapes is
  the part still to build.
- Exit codes are documented per command and match the code.

## 2. Lock format

**Commitment.** `domain.lock.json` written by any 1.x gojo is readable by any
later 1.x gojo; a lock a newer gojo wrote is refused with an upgrade hint, as
today.

**Today.** `lockFormat: 2`, recorded with `engine.version`. Format-1 locks
stay readable and `gojo sync --update-lock` upgrades them.
`domain.lock.schema.json` describes the file.

**Required before 1.0**

- The format is declared final for 1.x in `domain.lock.schema.json` and in the
  [lock reference](../reference/lock.md): what each field means and which are
  covered by `sync --frozen`.
- Any later change is additive, or bumps `lockFormat` and ships a reader for
  the old one plus a CHANGELOG migration note.
- A test keeps a sample of every released lock format and proves the current
  gojo reads it.

## 3. Config schema

**Commitment.** A valid `domain.json`, environment `gojo.json` or
`domain.local.json` stays valid in every 1.x release. A key is removed or
renamed only through deprecation.

**Today.** `domain.json` and `gojo.json` both carry `schemaVersion: 1`, and
`domain.json` is validated against `domain.schema.json` with unknown
properties rejected. The machine-local override accepts a fixed list of keys.

**Required before 1.0**

- The schema is reviewed key by key: every key is kept, deprecated or removed,
  and the unknown-key rule is documented as part of the commitment.
- Other persisted formats get the same treatment and a version field if they
  lack one: the task record (`schema: 1`), the trust store
  (`schemaVersion: 1`), `~/.gojo/settings.json`, the MCP catalog and the
  combined MCP manifest.
- Adding a key never changes the meaning of an existing workspace.

## 4. Migration notes for pre-1.0 breaks

Everything that broke members before 1.0 is written down once, so someone on
an old version can get to 1.0 without reading the whole CHANGELOG. The table
is seeded from the Breaking, Removed and Deprecated entries of the CHANGELOG.

| Release | Break | What to do |
|---|---|---|
| 0.9.0 | the `--submodules` and `--no-submodules` flags of `repo add` and the per-repository `submodules` field in `domain.json` removed | delete the field; submodule registration is the default and `repositories.submodules: false` makes an inventory-only workspace |
| 0.8.0 | `domain.json` is validated against `domain.schema.json` and unknown properties are rejected; `domain.lock.json` moved to `lockFormat: 2` | remove undeclared keys; run `gojo sync --update-lock` to upgrade a format-1 lock |
| 0.13.0 | `gojo init <url>` deprecated | use `gojo clone <url>` |
| 0.15.0 | the `experimental` block in `domain.json` deprecated (accepted and ignored) | remove it |
| 0.16.0 | the commands `configure` and `boot` replaced by `gojo setup` | update scripts, docs and workspaces that call the old names |
| 0.16.1 | a `GOJO_WORKSPACE` line in gojo's `.env` is no longer read; `GOJO_PROFILE` and the `--git-ssh` flag of `setup` (with `GOJO_GIT_SSH`, `AGENT_WORKSPACE_GIT_SSH`) deprecated | pick the workspace with `--workspace`, the shell variable or `gojo workspaces use`; use `gojo profile use` or `gojo settings set defaultProfile`; use `gojo clone <url>` |
| 0.17.0 | the `--home` flag of `clone` deprecated | drop the flag; the gojo home is the default |
| 0.40.0 (target) | legacy `gojo task` removed | use `gojo start` and `gojo finish`; finish open legacy tasks first |

**Required before 1.0**

- Every Breaking and Removed CHANGELOG entry from now on carries a migration
  sentence; the [release checklist](release-train.md#release-owner-checklist)
  enforces it.
- The maintainers audit the Changed entries of every earlier release for
  breaks that were not labeled Breaking, and add what they find to this table.
  That audit has not been done yet.
- The table is copied into the 1.0 release notes as the upgrade guide.

## 5. Security and trust

- [SECURITY.md](../../SECURITY.md) matches the code: the write inventory was
  re-derived from the source for the release candidate.
- The gateway client-authentication default is confirmed and written in
  SECURITY.md. Client auth is on by default today, with
  `GOJO_MCP_REQUIRE_TOKEN=0` as the opt-out for a loopback gateway; 1.0 keeps
  that default, or the document says why not. The change to on-by-default is
  recorded in the CHANGELOG with a migration sentence once it is released.
- The [second-reviewer policy](review-policy.md) has been applied to every
  change in its areas since the pilot began, and the maintainers decide whether
  to enforce it with `CODEOWNERS` and branch protection.

## 6. Proven in use

From the [pilot measurement guide](pilot-measurement.md), over the last four
consecutive weekly trains of the pilot:

- no train needed an off-train fix for data loss, a broken install or a
  security problem;
- no unplanned Breaking or Removed entry (every one was announced as a
  deprecation at least one train earlier);
- clean finish rate at or above 80 percent;
- merged worktrees cleaned within seven days of the merge for at least 90
  percent of tasks;
- no more than one guard false positive per member per week.

## 7. Platforms and documentation

- A support matrix is published: which operating systems and Node versions are
  tested in CI (Ubuntu and macOS with Node 20 today), which are run by hand and
  which are best effort (the Windows shim).
- The README quickstart has been followed start to finish by someone who had
  not used gojo, on a clean machine, within the last release.
- Every reference page is current and `tests/command-contract.test.sh` passes
  over it.

## Sign-off

The release that is 1.0.0 is cut from a pull request whose description ticks
each numbered section above with a link to its evidence, and names the
maintainer who checked it.
