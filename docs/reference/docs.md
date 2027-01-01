# Docs about a repository: `gojo docs`

Write docs about a product repository, share them through the workspace repository, and send them as one pull request. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

The docs live in the workspace repository, in
`<context>/repos/<group>/<repo>/`. The product repository is never touched, and
its main clone stays read-only. Several repositories can share one session and
one pull request.

```mermaid
flowchart LR
  A["gojo docs shop/api"] --> B[Worktree of the workspace repository]
  B --> C[Claude opens in the read-only code, docs folder attached]
  C --> D["gojo docs finish: shows the plan"]
  D --> E["gojo docs finish --apply: one pull request"]
  E --> F["After the merge: gojo docs finish --cleanup"]
```

## Start or resume a session

    gojo docs shop/api
    gojo docs shop/api,shop/web

The short name (`api`) works when only one repository has it. The same set of
repositories always resumes its open session. `--name NAME` chooses the
session's name; the default is `docs-<group>-<repo>`, with `-and-N-more` when
there are several repositories. The name is also the branch.

A session needs three things: the workspace is a Git repository with an
`origin`, the team branch is on `origin`, and the product repositories are
cloned. The team branch has the name of the team: with `"teamName": "shop"` in
`domain.json`, the workspace repository needs a branch `shop` on `origin`. The
session starts from it and the pull request goes back to it. Without that branch
gojo stops with `the workspace repository has no branch shop on origin`. A
workspace without `teamName` uses the default branch of `origin`.

gojo makes a worktree of the workspace repository in
`.worktrees/_workspace/<name>/`, on a new branch from the freshly fetched team
branch. Your own checkout of the workspace isn't touched, so uncommitted changes
there don't matter. A docs folder without files gets a `README.md` to start
from.

On a terminal, gojo then opens `claude` in the code of the first repository,
with the docs folder attached. With `--no-open`, or without a terminal, it
prints the command instead:

```text
==> docs session docs-shop-api - started
  shop/api: write in …/.worktrees/_workspace/docs-shop-api/context/repos/shop/api; the code in …/repos/shop/api is read-only
  open Claude with:
  cd …/repos/shop/api && GOJO_DOCS_DIR=… claude --add-dir …
  when the docs are ready: gojo docs finish docs-shop-api
```

With several repositories, the other code and docs folders are attached too, and
gojo prints one command per repository as well, for a session about only that
one.

A session in the code folder reads your user settings, so it needs the gojo
plugin, or the hooks from `gojo hooks install --scope user`. gojo warns when it
finds neither.

`gojo docs list` shows the open sessions; `gojo status` shows them too.

When the branch name is taken on `origin`, a session without `--name` gets the
next free one, such as `docs-shop-api-2`. A start that was interrupted is
completed by running the same command again.

## Where files go

Skills that document a repository often write `docs/ARCHITECTURE.md` next to the
code. In a docs session the guard refuses that write and names the right place:
the same path in the docs folder, without the leading `docs/`. The agent then
writes `context/repos/shop/api/ARCHITECTURE.md` in the session's worktree.

Only Markdown, Mermaid, SVG and PNG files are allowed; the limits are in
[Shared context](context.md#the-shared-context-folder). What the guard checks,
and what it doesn't see, is in
[Shared folders in the guard](agents.md#shared-folders-in-the-guard).

Nobody commits in the docs worktree by hand. `gojo docs finish --apply` does it.

## `--scratch`: a copy where writing is allowed

    gojo docs shop/api --scratch

Some tools have to build the code or write files next to it. `--scratch` adds a
throwaway worktree of the product repository, on a branch `<name>-scratch` that
starts from the repository's declared branch. The session opens there. gojo never
pushes the scratch branch. The guard refuses every `git push` an agent runs from
it, whatever the remote or branch, and gojo sets the branch up so that a plain
`git push` fails for you too. The docs go out with `gojo docs finish`, and a code
change goes through a task. You can add `--scratch` to a session that is already
open.

Markdown and Mermaid files that a tool wrote in the scratch copy are picked up by
`gojo docs finish`. It takes files that are new or changed compared with the
start of the branch, leaves out files that Git ignores and symbolic links, and
drops a leading `docs/` from the path. SVG and PNG images that such a Markdown
file shows come along; a warning names the ones that can't.

## Send the docs

    gojo docs finish                      # the session you are in, or the only open one
    gojo docs finish shop/api
    gojo docs finish shop/api --apply

Without `--apply` nothing changes. gojo lists the changed files per repository,
the files it would copy from a scratch copy, and what blocks the session. It exits 1
when something is blocked.

```text
==> docs session docs-shop-api - dry run; nothing is committed, pushed or removed
  repositories: shop/api
  shop/api: 2 changed file(s) in context/repos/shop/api/
    new  README.md
    new  architecture.md
  shop/api, scratch worktree: docs written there
    copy  docs/FLOWS.md -> context/repos/shop/api/FLOWS.md
```

`--apply`:

1. copies the files from the scratch copy. A file that already exists with
   other content blocks the run; nothing is overwritten;
2. checks the changed files. A wrong type or size blocks the run. A link that
   leads nowhere is only a warning, and the docs are sent;
3. commits the context folder, and nothing else, to the session's branch;
4. merges what teammates pushed to that branch;
5. pushes the branch of the workspace repository, never forced;
6. opens one pull request into the team branch and asks `context.reviewers` for a
   review. `--draft` opens it as a draft.

Run it again after more changes: it updates the same pull request. A session
where only the `README.md` that gojo made is new has nothing to send.

`--exclude GLOB` leaves files of the scratch copy out; repeat it for more. `*`
and `?` match within one folder, `**` across folders. A pattern that matches
nothing blocks the run.

A doc that the workspace's `.gitignore` covers is never sent. The plan and
`--apply` warn about it.

When origin refuses the push, for example because of a branch rule or a secret
scan, gojo shows what origin said. The docs stay committed in the session.

### Together with teammates

A teammate can push to the session's branch. The next `--apply` merges those
commits, pushes, and updates the same pull request.

When both of you changed the same lines, `--apply` stops. Your docs are
committed, nothing is pushed, and the merge stays open. gojo names the files and
what to do:

- **a text with conflict markers:** keep the text that is right, and remove the
  lines with `<<<<<<<`, `=======` and `>>>>>>>`;
- **a picture, or a file that one side deleted:** put the right version in the
  folder, or delete the file. To send what is in the folder now, add `-y`.

Then run the same command again. It finishes the merge and sends the docs. An
agent asks the user which version is right first.

If somebody else owns the branch of that name on `origin`, gojo doesn't touch it.
`--apply` gives your branch the next free name, such as `docs-shop-api-2`, and
opens a pull request of its own. The session keeps its name.

When the team branch changed the same files, the plan warns that the pull request
has a conflict. gojo doesn't merge the team branch into a session: a person does
that with Git.

### Files outside the context folder

Only files in the context folder can be sent. A change anywhere else in the docs
worktree blocks the session until it is undone.

The history counts too. When somebody committed such a file by hand, gojo pushes
nothing, even if a later commit removed it, because the push would publish it. It
names the commits. It also prints the `git reset --soft` command that keeps the
docs and drops those commits. When the session also holds a merge that isn't on
`origin`, no such command is safe, and gojo says that a person has to rebuild the
branch.

gojo opens pull requests on GitHub (with `gh`) and Azure DevOps (with `az`). For
another Git host, `finish` is blocked and tells you which branch to commit and
push, and which branch to open the pull request against.

## Clean up

    gojo docs finish shop/api --cleanup

After the merge this removes the session's worktrees and local branches. A
scratch copy goes with everything in it, code changes and commits included. Only
docs there that were not sent stop that: gojo then keeps the copy and the
session, names the files and exits 1. `--cleanup --exclude GLOB` drops them.

gojo also keeps the session, and says why, when:

- its pull request isn't merged;
- the context folder holds docs that Git ignores. Move or rename them and send
  them, or drop them with `--cleanup --exclude GLOB`;
- the pull request was merged without this session's last commit, and files are
  missing or different on the team branch.

A session without any docs can be cleaned up without a pull request.

`gojo worktree remove` refuses the worktree of an open docs session and names the
cleanup command. `--force` removes it at once, with the docs that were not sent.

## Read the docs in a browser

    gojo docs view
    gojo docs view shop/api

This opens the Docs view of the gateway console: the workspace's shared docs, the
docs of each repository, the wiki, and the drafts of open sessions, marked
"draft, not merged". It needs a running gateway (`gojo mcp up`) and never starts
one.

- **Large folders:** it lists up to 3,000 files and 16 folder levels per
  workspace, and says when that isn't everything.
- **Large files:** a text can have 1 MiB, an image 8 MiB.
- **Pictures:** an SVG or PNG that would keep the browser busy for long isn't
  drawn. The view shows the reason and a link that downloads the file.
- **Links:** a link to another document stays in the view, and a web address opens
  in a new tab. A link that leads anywhere else is shown as text. Images from other
  sites are never loaded.

The exact limits are in [console.md](console.md).

## With `gojo start` and `gojo finish`

`gojo start <name> --repos shop/api --docs` starts the same kind of session under
the name you give. It prints the command and doesn't open Claude. `--base`,
`--locked-base` and `--order` don't apply, because the session starts from the
team branch. `gojo finish <name>` works for a docs session as `gojo docs finish`
does.

Up to 0.41.0, `gojo start --docs` wrote docs on a branch that stays on this
machine. That is now `gojo start <name> --repos … --docs --local`; see
[A local gojo branch for team docs](follow.md#a-local-gojo-branch-for-team-docs). A local
docs task started with an older gojo resumes and finishes without `--local`.
