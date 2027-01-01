# Upgrading to 0.42

For team members, and for whoever looks after the team's workspace. The full list
of changes is in the [CHANGELOG](../CHANGELOG.md).

## What changes for you

- **Your workspace stays where it is.** Only new ones go to
  `~/gojo/<organization>/<workspace>`. See [layout](reference/layout.md).
- **Docs about a repository are shared.** `gojo docs shop/api` opens Claude in the
  read-only code with a docs folder attached, and `gojo docs finish --apply` sends
  the docs as one pull request to the workspace repository. See
  [docs sessions](reference/docs.md).
- **`gojo start --docs` does the same now.** For docs that stay on your machine,
  use `gojo start <name> --repos <group/repo> --docs --local`.
- **Artifacts can be shared.** When your organization turns it on, `artifacts/`
  becomes a link to a shared folder, and `gojo artifacts publish` sends your files
  to the team. See [artifacts](reference/artifacts.md).
- **Open tasks go on.** gojo finds the records of tasks you started before. New
  records are in `.gojo/state/`, where 0.41.0 doesn't look, so don't go back to
  the older gojo in the middle of a task.

What doesn't work well yet is in the
[known limits](../CHANGELOG.md#known-limits-in-0420).

## Every member: upgrade

This release also fixes a security problem in older versions, so upgrade even if you
need nothing else from it. See Security in the [CHANGELOG](../CHANGELOG.md).

Everybody who uses a workspace upgrades before anyone turns on something new in
it. Upgrade the CLI first, then the plugin:

```bash
brew upgrade gojo                       # or: npm install -g @gouravb20/gojo
gojo --version                          # 0.42.0
claude plugin update gojo@gojo          # only if you use the gojo plugin
```

Then, in each workspace:

```bash
gojo sync                               # hooks, CLAUDE.md, and the shared artifacts if there are any
gojo doctor
```

If the gateway runs, `gojo mcp restart` once. The Docs view and the artifacts of
all workspaces need the new gateway. Start new Claude Code sessions, because an
open session keeps the hooks it started with.

`gojo sync` may update `domain.schema.json`, `domain.lock.schema.json` and
`.gitignore`. One person commits them for the team. If you run `gojo doctor` before
the first sync, it warns that `.gitignore` has no line `/.gojo/state/` yet. That is
no failure, and the sync adds the line.

## Maintainers: turn things on for the team

Wait until everyone is on 0.42.0. A `domain.json` with `context.reviewers`,
`artifacts.folder` or `artifacts.maxFileMiB` stops every gojo command that reads it
on 0.41.0. `organization` and `artifacts` in the profile's `gojo.json` don't:
0.41.0 ignores them.

### The organization and shared artifacts

1. Make a Git repository for the artifacts. It can be empty. Everyone who should
   see the artifacts needs read access, and everyone who publishes needs to be
   able to push to its branch. **Whoever can read it can read the artifacts of
   every workspace in the organization.**
2. Add both keys to the profile's `gojo.json`, the same in every profile of the
   organization:

   ```json
   "organization": "acme",
   "artifacts": { "repo": "git@git.example.com:acme/artifacts.git", "ref": "main" }
   ```

3. Run `gojo sync --update-lock` in the workspace and commit the change with the
   lock. A profile in its own Git repository is changed there first; the lock then
   picks up the new version.
4. After the merge, members pull the workspace and run `gojo sync`. In strict trust
   mode, or when the change didn't come through the team branch, gojo asks them
   to review the changed profile.

Members with files in `artifacts/` keep them. `gojo sync` tells them which folder
to move them to. A workspace that already has its own `artifacts.repo` keeps using
it. To join the organization's repository, run `gojo artifacts unset` there, then
`gojo sync`, and follow what it says about the files that are there.

On Windows the link isn't made in this release, so artifacts stay local there.

### Shared docs

Docs sessions start from the team branch and send their pull requests to it. The
team name is the name of that branch, so check that the workspace repository has a
branch called like `teamName` in `domain.json` on its `origin`.

1. Decide who reviews docs pull requests, and set it in `domain.json`:

   ```json
   "context": { "source": "docs", "reviewers": ["acme/docs-team"] }
   ```

   Keep `"source": "docs"` when your docs are in `docs/`. Moving to `context/` is
   optional; [the steps](reference/context.md#existing-workspaces) are short.
2. Run `gojo context update` once. It writes `repos.md`, the list of repositories.
   A `repos.md` that you wrote yourself is left alone.
3. Run `gojo context check`, fix what it reports, and commit.

Only documentation belongs in the shared folder: Markdown, Mermaid, SVG and PNG,
up to 1 MiB per file and 8 MiB per repository. How far that goes depends on
`context.source`:

- **`docs`** (or no `source`): only below `docs/repos/` and in docs sessions. The
  rest of `docs/` stays as free as it was.
- **anything else**, such as `context`: the whole folder. The guard refuses new
  files of other types. Files that Git already tracks stay editable and may move
  within the folder, but not into its `repos/`. `gojo context check` names them in
  one warning and still exits 0.

Where the rule holds, the guard also refuses to copy in a folder with more than
2,000 files.

`gojo docs finish --apply` opens pull requests on GitHub and Azure DevOps, with `gh`
or `az` signed in on the member's machine. On another Git host, members push the
branch and open the pull request themselves.

Tell members to run `gojo hooks install --scope user` if they don't use the plugin.
Without one of the two, a session in the code of a repository has no guard and
doesn't learn where the docs go.
