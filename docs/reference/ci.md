# CI, example domain and current limits

How the test suite runs, the example domain and what is not implemented. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## CI and example domain

Four GitHub Actions workflows live in `.github/workflows/`:

| Workflow | Trigger | What it does |
|---|---|---|
| `test.yml` | push to `main`, pull requests, manual | The full shell suite (`tests/run.sh`) on `ubuntu-latest` and `macos-latest` (Node 20, Python 3.12, `fail-fast` off, one run and no retry); a `syntax` job (`node --check` on every module and a Python compile check of the gateway engine); a `plugin-validate` job that installs the pinned Claude Code and runs `claude plugin validate` with `--strict` on `plugins/gojo` and on `.claude-plugin/marketplace.json` |
| `publish.yml` | push to `main`, manual | Version-gated release. Checks the release gate, and when the version is not on npm yet runs the test suites on Ubuntu, publishes with provenance, tags `vX.Y.Z` and creates the GitHub release. It runs no paid model eval. See the [release train](../maintainers/release-train.md) |
| `plugin-evals.yml` | manual dispatch only | Paid plugin evals for two models, one at a time, capped at `--max-cost-usd 2` each, in the protected `plugin-evals` environment. Never uses real MCP servers |
| `provider-smoke.yml` | manual dispatch only | The real-provider smoke test below, in the protected `provider-smoke` environment |

Three interactive prompt tests need `expect(1)` and skip without it; install it
before running the suite locally (`sudo apt install expect` or `brew install
expect`). CI installs it on Ubuntu and checks that it exists on macOS. The
native Windows shim is supported but not covered by the bash suite, which
refuses Git Bash/MSYS. Suites use temporary directories, local bare
repositories and isolated `HOME`/Git config; no test needs network access.
[`domains/example`](../../domains/example) is a minimal public-repository
domain you can copy into a fresh workspace.

### Provider smoke test

`scripts/provider-smoke.sh`, run by `provider-smoke.yml`, exercises the
start-to-finish loop against a real GitHub or Azure DevOps sandbox repository.
It **mutates** that repository: it pushes a throwaway branch, opens a draft pull
request, closes (GitHub) or abandons (Azure DevOps) it and deletes the branch.
Point it only at a repository that exists for this purpose.

In order, with every step checked:

1. `gojo start SMOKE-<run id> --repos smoke/<name>` in a throwaway workspace,
   then one commit in the task worktree.
2. `gojo finish --apply --draft` opens exactly one draft pull request.
3. A second `gojo finish --apply --draft` is a no-op that opens no second pull
   request (resumable).
4. The pull request is closed or abandoned.
5. The read-only plan still finds the closed pull request and proposes no
   duplicate.

The workflow needs a `provider-smoke` environment with these settings:

| Name | Kind | Used for |
|---|---|---|
| `SMOKE_GITHUB_REPO` | variable | clone URL of the GitHub sandbox repository |
| `SMOKE_ADO_REPO` | variable | clone URL of the Azure DevOps sandbox repository |
| `SMOKE_BASE` | variable, optional | base branch, default `main` |
| `SMOKE_GITHUB_TOKEN` | secret | `GH_TOKEN` for `gh` |
| `SMOKE_ADO_PAT` | secret | `AZURE_DEVOPS_EXT_PAT` for `az` |

The script refuses to start unless `GOJO_SMOKE_CONFIRM=mutate-sandbox` is set
(the workflow sets it). It keeps gojo's state, config, workspace home and
credential file in a temporary directory, never reads or prints the provider
credentials, and closes the pull request and removes the directory when it
exits, including on failure.

**Status: it has never been run against a live provider.** The script and
workflow are written and checked statically (`tests/ci-workflows.test.sh`),
but nobody has yet run them end to end, so treat the first dispatch as a trial
of the smoke test itself, not as evidence that finish works against a live
provider.

## Current limits

- `gojo sync` never pulls, resets or cleans existing repositories. In a
  workspace that follows origin (the default with a `teamName`, see
  [follow.md](follow.md)) it fetches and fast-forwards the main clones; `--frozen`
  and `GOJO_FOLLOW=0` leave them alone, and `gojo repo update` does the same on demand.
- Closing herdr tabs on `worktree remove`, `sync --dry-run --json`, and exposing
  status/whoami/task tools through the MCP gateway are not implemented.
- `runtime.target` is reserved; MCP supervision is host-only in this bundle.
- Host reboot recovery remains future work.
- Skill/plugin adoption and private transcript transfer are designed but not
  implemented (folder adoption for the wiki, artifacts and tasks repositories
  is implemented).
