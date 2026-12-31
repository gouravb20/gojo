# The domain, the workspace contract and reconciliation

`domain.json`, `gojo.json`, the workspace layout, wiki and artifacts, documentation conventions, what `gojo sync` does and local overrides. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Domain quick start

```bash
gojo clone <workspace-repository>   # clone a team workspace, register it, first sync
cd <workspace> && gojo sync        # converge after domain changes
gojo doctor                        # diagnose drift and unsafe tracked state
```

Or turn a directory you already have into a workspace:

```bash
cd ~/my-domain && gojo init        # writes domain.json, registers, first sync
```

`gojo init` picks the environment from what the directory carries
(`--profile NAME`; else `.gojo/profile`, else the single
`.gojo/profiles/<name>`; else your default; else the bundled `base`) and says
which it chose. It lists Git checkouts already in the directory but does not
declare them: a declared clone is a read-only main clone with work moved to
task worktrees, so pass `--repos` to opt in. A directory that already has a
`domain.json` is registered as it is. It refuses your home directory and any
place inside another workspace. `gojo init <url>` still clones but is
deprecated; use `gojo clone`.

Scaffolding copies `domain.json`, `domain.schema.json`, and
`domain.lock.schema.json`. The profile is the workspace's `domain.json`
`profile` (`gojo profile use <name>`); for a new workspace gojo uses
`~/.gojo/settings.json` `defaultProfile` (`gojo settings set defaultProfile
<name>`), then the bundled default `base` (organization-neutral). The
`GOJO_PROFILE` variable is deprecated since 0.16.1. Organization environments are installed next to
it (`profiles/<name>/`, `~/.gojo/profiles/<name>/`) or come from Git.
`--no-plugins` and `--no-mcp` defer those reconcilers.

Gojo clones missing declared repositories. By default each declared repository
is a submodule of the workspace repository: `gojo sync` registers it
(`.gitmodules` plus a gitlink). By default the change is staged and not
committed; `gojo sync --commit` makes the local commit, in one commit that
holds only those paths, and nothing is ever pushed. Nested submodules inside a declared repository
are not supported and never initialized. Set `repositories.submodules` to
`false` for an inventory-only superproject: existing empty gitlink directories
are cloned into independently, and gojo registers nothing.
Gojo does **not** pull, reset, or clean existing repository clones. In a workspace
that follows origin (`repositories.follow`, default `origin` with a `teamName`;
per-repository `"pinned": true`) it fast-forwards them and nothing else; see
[follow.md](follow.md).

A repository's `ref` is the one branch setting to maintain. The main clone
follows it, task worktrees start from it, and `gojo finish` opens pull requests
against it; see [worktrees.md](worktrees.md).

## `domain.json` versus `gojo.json`

| File | Scope | Question it answers |
|---|---|---|
| `domain.json` | One workspace | What repositories, docs, skills, worktrees, MCP routes, runtime, and profile does this workspace want? |
| `gojo.json` | One reusable profile package | What capabilities, defaults, plugins, and MCP catalog does this profile provide to any domain that selects it? |
| `domain.lock.json` | One workspace's resolved inputs | Which exact commits, versions, and hashes reproduce those selections? |
| `domain.local.json` | One machine | Which non-secret local paths or feature overrides apply here? |

In short: **the domain describes the workspace; the profile describes reusable
behavior; the engine performs the work.** Profile manifests live at
`profiles/<name>/gojo.json` or the workspace-local
`.gojo/profiles/<name>/gojo.json`.

`~/.gojo.json` is this machine's credential store and is separate from profile
manifests.

### Theme terminology

**Technique** is the best Gojo-themed alternative to “profile”: a Domain is the
workspace, while a Technique supplies reusable capabilities to that workspace.
A future user-facing command could be `gojo technique create <name>`. The
current implementation and directories still use `profiles/`; no terminology
migration has been performed beyond the `gojo.json` profile manifest.

## Workspace contract

```text
<workspace>/
  domain.json              shared desired state; commit and review it
  domain.lock.json         resolved source versions; commit it
  domain.schema.json       manifest editor/CI schema (gojo keeps it current)
  domain.lock.schema.json  lock editor/CI schema (gojo keeps it current)
  domain.local.json        non-secret machine overrides; always ignored

  .gojo/                   shared agent infrastructure
    skills/                team-authored skills
    hooks/                 team-authored hooks
    plugins/               future local plugin sources
    mcp/                   optional workspace gateway and policy
    claude/                optional complete shared Claude configuration
    heal/                  optional proposals to fix the workspace's guidance
    state/                 task records and notes of this machine; always ignored

  context/                 reviewed docs for agents and people (docs/ in older workspaces)
  wiki/                    Markdown-only documentation, written for humans
  artifacts/               HTML and Markdown outputs: a local folder, a link into the
                           organization's artifacts, or a Git submodule
  tasks/                   repo tasks, a Git submodule (see Tasks)
  repos/                   code repositories and submodules
  .worktrees/              derived worktrees; always ignored
  .claude/                 generated local runtime state; always ignored
```

`context.source` names the shared docs folder: `context` in a new workspace, and
`docs` when the setting is missing. See [Shared context](context.md). Where the
workspace itself goes is in [Workspace layout](layout.md).

`context/`, `wiki/`, `artifacts/`, `tasks/`, and `repos/` are consumption conventions, not
access boundaries. Anything committed is visible to people and agents with
repository access. Never put secrets in the manifest, local override, `.gojo/`,
`context/`, `wiki/`, or `artifacts/`.

### Wiki and artifacts

```mermaid
flowchart LR
  D[context/ reviewed docs] --- W[wiki/ Markdown for humans] --- A[artifacts/ HTML + Markdown]
  W -. optional .-> WR[(wiki repository)]
  A -. link .-> OA[(the organization's artifacts repository)]
  A -. or Git submodule .-> AR[(the workspace's own artifacts repository)]
```

```json
{
  "wiki":      { "path": "wiki",      "repo": "<git-url>", "ref": "main" },
  "artifacts": { "path": "artifacts", "repo": "<git-url>", "ref": "main" }
}
```

Both keys are optional; `path` defaults to the key name and `repo`/`ref` are
only needed when the folder has its own repository.

- **`wiki`** is Markdown-only documentation that people read first and agents
  may also consult. Without `repo` it is a folder tracked by the workspace
  repository. With `repo` it is an independent clone, ignored by the workspace
  repository and recorded in `domain.lock.json` like any declared repository.
  `gojo sync` and `gojo doctor` warn about files that are not Markdown
  (`.order` and dotfiles are allowed); put HTML in `artifacts/`.
- **`artifacts`** holds HTML and Markdown outputs: rendered reports, dashboards,
  generated pages. When the environment declares the organization's artifacts
  repository, the folder is a link into it; see [artifacts](artifacts.md). With
  `artifacts.repo` in `domain.json` the workspace has a repository of its own: the
  folder is a Git submodule of the workspace: `gojo sync` clones it on its
  branch and registers the submodule (`.gitmodules` plus the gitlink, committed
  locally) right away, so `git add` never offers to embed the folder; it is not
  detached and not locked, since artifacts change often, and `gojo publish`
  records its current commit as the gitlink. Without either
  the folder is local to this machine, ignored by Git, and may
  be lost: `gojo sync` and `gojo doctor` warn about that every time.

`gojo new` asks for both repository URLs (`--wiki URL` and `--artifacts URL`
skip the questions; a blank answer keeps the local folder). Change them later
with `gojo wiki set <url> [--ref BRANCH]` and `gojo artifacts set <url>
[--ref BRANCH]` (`unset` removes the repository, `show` prints the current
setting), then run `gojo sync --update-lock`.

**From local to shared.** A folder that already has files when it gains a
repository is adopted, not refused. `set` probes the remote first — an
unreachable or empty repository, or a missing `--ref` branch, fails *before*
`domain.json` changes — and warns what sync will do. `gojo sync` (never
`--frozen`) clones the repository to a temporary sibling, copies your files
into the clone as uncommitted changes (a file that already exists on the remote
wins; the differing local copy is kept as `<name>.local`), verifies the copy
byte for byte, and swaps the folder in atomically. Your original folder is kept
as `.<name>.gojo-prev-*` next to the new clone — check the clone, then remove
it; `gojo doctor` warns until you do. Adoption never deletes or overwrites
local files. The same applies to the tasks repository (see [Legacy tasks](tasks.md)).

### Documentation conventions

- Use the shared context folder (`context.source`: `context/`, or `docs/` in a
  workspace from before 0.42.0) for architecture invariants, operating procedures,
  durable decisions, and other curated agent context. Docs about one repository are
  in `<folder>/repos/<group>/<repo>/`. If you write your own `.gitignore` rule for
  the clones, anchor it (`/repos/`): `repos/` also hides that folder.
- Use `wiki/` for Markdown prose written for people: guides, runbooks, notes.
- Use `artifacts/` for rendered or HTML outputs; agents save generated reports
  and pages there, not in `wiki/` or the context folder.
- **Prefer Mermaid for diagrams.** Embed Mermaid source in Markdown so diagrams
  are reviewable, diffable, and editable through Git.

### Reconciliation

`gojo sync` currently:

- creates the layout and missing repository, wiki and artifacts clones (a
  wiki or artifacts folder without a repository is created empty);
- clones the organization's artifacts repository, when the environment declares one,
  and links the workspace's folder to it (see [artifacts](artifacts.md));
- registers each declared repository as a workspace submodule (one level, never
  recursive) unless `repositories.submodules` is `false`, and skips this under
  `--frozen`;
- materializes `.gojo/skills` and `.gojo/hooks` into their `.claude`
  subdirectories. A local asset entry with `target: "claude"` instead
  materializes every top-level item from its source into `.claude` (for example
  `.gojo/claude/agents` and `.gojo/claude/settings.json`);
- backs up a changed managed asset while preserving unrelated personal assets;
- installs `skills` entries with `source: "apm"` through APM;
- installs mandatory profile plugins when enabled by the profile;
- reconciles MCP state when `mcp.enabled` is true: it starts and reconciles
  the gateway (also checked by `gojo doctor`). Client registration is not
  gated by `mcp.enabled` — `gojo setup` and `gojo mcp clients` register
  the declared routes regardless (see the
  [MCP client setup guide](../mcp-clients.md)).

A second sync with unchanged inputs does not rewrite assets or create backups.
`--no-plugins` skips APM and profile plugins; `--no-mcp` skips MCP work and
Git bundle sources (no clone, fetch or SSH probe; retry with
`gojo mcp bundle sync`).

### Ignore invariants and local overrides

Every domain sync writes these rules to `.gitignore` and `.git/info/exclude`:

```gitignore
/.claude/
/.worktrees/
/domain.local.json
/.gojo/state/
/.gojo/context/active/
/.gojo/context/tasks/
```

Custom in-workspace worktree roots and independently cloned repositories are
also ignored. `gojo doctor` fails if generated state is tracked; it never
silently untracks or deletes it.

`domain.local.json` is deep-merged over the domain, with arrays replaced. Only
these machine overrides are allowed:

- `worktrees.root`, including an absolute external path;
- `runtime.target` (reserved; MCP currently runs on the host);
- `mcp.enabled`;
- `mcp.servers` — this machine's connector subset; it fully replaces the
  shared list here (client registration, gateway routes, doctor and
  credentials all follow the local subset);
- `mcp.clients` — per-client denylist,
  `{"<client id>": {"disabled": ["<route>", ...]}}` with client ids
  `claude-code`, `cursor`, `claude-desktop` and `codex`; written by
  `gojo mcp disable <name> --client <id>` (see [MCP](mcp.md#per-client-registration));
- `mcp.gateway`.

Malformed JSON or shared repository/skill declarations in the local override
fail closed. Credentials do not belong there.
