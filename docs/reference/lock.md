# Replication lock

`domain.lock.json`, what it records and how it is updated. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

The first complete sync writes deterministic `domain.lock.json`, with no
timestamp or machine-local source paths. It records:

- declared repository commits;
- hashes of the shared context folder and of each declared local skill, hook, and
  Claude folder;
- the selected profile's name, source kind, ref, commit, folder (a Git profile
  kept in a folder), and asset hash;
- profile content hashes, and the gojo engine version (`lockFormat: 2`);
- APM versions and Git-profile-plugin commits;
- the shared runtime declaration.

```bash
gojo sync                    # create a missing lock; otherwise check its contract
gojo sync --update-lock      # deliberately record current clean inputs
gojo sync --frozen           # enforce without writing; intended for CI/replicas
gojo doctor                  # report lock and source drift
```

Rules:

- Missing repositories and Git-based profile plugins resolve to locked commits.
- New worktrees use the repository's locked commit only with `--locked-base`;
  explicit `--base` wins.
- `--update-lock` does not fetch or pull existing repositories. Update them
  deliberately first, then lock their clean HEADs. Dirty repositories fail.
- Shared manifest, asset, or profile changes require `--update-lock`. A
  different gojo engine version only warns; it does not invalidate the lock.
  `sync --frozen` remains strict on every recorded content hash except the one
  below.
- The hash of the shared context folder is recorded, not compared: it is
  documentation that changes with every docs pull request, so a change there never
  makes the lock stale.
- APM declarations need an immutable `#version`.
- An initial `--no-plugins` sync on an environment with mandatory Git plugins
  writes the lock with those plugin entries marked pending, so the workspace
  has a usable lock; a later full sync resolves them. A lock with pending
  plugin entries is accepted by `doctor` and is completed, not failed.
- Commit `domain.lock.json` and `domain.lock.schema.json` with the domain.

The lock provides deterministic **source resolution** for covered inputs. It
does not claim byte-identical OS packages, registry artifacts, native modules,
or machines.

Current locks use `lockFormat: 2`, which records `engine.version` instead of an
engine content hash. Older format-1 locks (with `engine.cliSha256`) remain
readable; `gojo sync --update-lock` upgrades them. A lock written by a newer
lock format than this gojo understands is refused with an upgrade hint.

The two schema copies in the workspace are for editors and CI that read the
workspace alone; gojo itself always validates against the schemas bundled with
the installed version. `gojo sync` creates a missing copy and refreshes one that
differs from the bundled schema (`--frozen` never rewrites an existing copy), and
`gojo doctor` warns when a copy is missing or out of date. A refreshed copy
records the gojo that wrote it in a `$comment`, and a gojo older than that leaves
the file alone, so teammates on different versions never undo each other. Commit
the refreshed file with the domain; local edits to these copies are overwritten.

Lock writes revalidate `domain.json` and the previous lock inside the file
lock. If either changed while sync was running, gojo refuses the stale write
and asks you to rerun `gojo sync --update-lock`.
