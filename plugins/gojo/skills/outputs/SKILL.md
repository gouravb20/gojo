---
name: outputs
disable-model-invocation: true
description: Where an agent writes reports, pages and documents in a gojo workspace - HTML to artifacts/, Markdown for people to wiki/, reviewed docs and agent context to context/, diagrams in Mermaid. Use whenever you are about to write a report, page, doc, runbook or diagram into a gojo workspace. Applies only inside a gojo workspace.
metadata:
  gojo-scope: workspace
  min-gojo: "0.11.0"
---

# gojo: outputs

Works only inside a gojo workspace (`gojo status --json` succeeds).

| You are writing | Put it in |
|---|---|
| HTML, a rendered page, a generated report, anything not Markdown | `artifacts/` |
| Markdown written for people: guides, runbooks, meeting notes | `wiki/` (Markdown only) |
| Reviewed docs for agents and people: architecture, decisions, procedures, glossary | `context/` (a workspace from before 0.42.0 may still use `docs/`) |
| Docs about one repository | `context/repos/<group>/<repo>/`, in a docs session: `gojo docs <group/repo>` |
| Notes about the task you are on | the task (`gojo task note <id> ...`) and the worktree notes dir |
| Code | a task worktree, never `repos/...` |

The real folder names come from `domain.json` (`wiki.path`, `artifacts.path`,
`context.source`); the managed block in `CLAUDE.md` states them.

## Docs about a repository

`repos/` is read-only. A skill or a request that says "write `docs/ARCHITECTURE.md`"
about a repository there means the shared docs of that repository
(needs gojo 0.42.0+):

1. `gojo status` names an open docs session. If there is none for the repository,
   start one: `gojo docs <group/repo> --no-open` prints the folder to write in.
2. Write the file there, without a leading `docs/`: `docs/ARCHITECTURE.md` becomes
   `<folder>/ARCHITECTURE.md`. If gojo refuses a write, use the path in its answer.
3. Do not commit or push. `gojo docs finish <group/repo>` shows what would be sent;
   `--apply`, after the user confirms, opens one pull request.

## Rules

- `context/` holds documentation only: Markdown, Mermaid, SVG and PNG, up to 1 MiB
  per file. Code goes to its repository, data and HTML to `artifacts/`. In a
  workspace that still uses `docs/`, this holds for `docs/repos/`. The
  `repos.md` in it is generated (`gojo context update`). `gojo context` prints the paths.
- `wiki/` is Markdown-only. HTML there makes `gojo doctor` warn. Move it to `artifacts/`.
- HTML in `artifacts/` must be self-contained: CSS in `<style>`, scripts in
  `<script>`, images as `data:` URLs. The gateway serves it sandboxed, so CSS,
  JS or image files referenced by relative path do not load.
- Diagrams: Mermaid source in a fenced `mermaid` block inside Markdown, so they
  review and diff in Git. No images of diagrams.
- Never put secrets, credentials, customer data or raw query rows in any of
  these folders; they are shared through Git.
- If `artifacts/` is a link, it leads to this workspace's folder in a clone the
  organization shares. Share it with `gojo artifacts publish -m "<what>"`. That is
  outward-facing: ask the user first. Never commit or push in that clone.
- `artifacts/`, `wiki/` and `tasks/` can be their own repositories (submodules):
  writing a file does not publish it. Say where the file is and let the user
  commit and push, or use `gojo worktree create artifacts <task>` for a branch.
- One topic per file with a descriptive name; update an existing doc rather than
  adding a near-duplicate.
