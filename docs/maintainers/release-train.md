# Weekly release train and member notes

gojo ships on a weekly train so members can predict when things change and
maintainers never carry a large, unreviewed diff. This page is the process;
the mechanics of the gates it names are in `tests/release-version.test.sh`
and `.github/workflows/publish.yml`.

## Cadence

- **One train a week**, on a fixed weekday the maintainers pick and keep.
- **Freeze at the start of train day.** Only fixes and documentation land after
  the freeze. Anything not merged and green by then rides the next train.
- **A train may be skipped** when `## [Unreleased]` in the
  [CHANGELOG](../../CHANGELOG.md) has no member-visible change, or when the
  gates are red. Never ship red to keep the schedule.
- **Off-train releases** are for fixes to data loss, a broken install, or a
  security problem only. They follow the same checklist and send the member
  note the same day.
- **One release owner per train**, rotating weekly. The owner runs the
  checklist, sends the member note and is the person members ask. Changes in
  the areas covered by the [second-reviewer policy](review-policy.md) still
  need their second review before the freeze.

## Release owner checklist

1. **Review `[Unreleased]`.** Each entry sits under Added, Changed, Fixed,
   Deprecated, Removed, Breaking or Security. Every Breaking or Removed entry
   carries a migration sentence: what a member types or edits to carry on.
   Every Deprecated entry names its replacement and, once one is set, its
   removal target (see [deprecations](../deprecations.md)). A change that moves
   or adds a write outside the workspace, or changes a security default, also
   updates [SECURITY.md](../../SECURITY.md).
2. **Cut the heading.** Rename `## [Unreleased]` to
   `## [X.Y.Z] - YYYY-MM-DD` and bump `version` in `package.json`. The release
   gate reads the first semantic-version heading in the CHANGELOG and requires
   it to equal the package version. `## [Unreleased]` is not a version, so
   entries left under it would be skipped by the gate and ship without a
   release heading: make sure nothing remains under it. Start a new empty
   `## [Unreleased]` afterwards.
3. **Rebuild generated files.** `node scripts/build-plugin.mjs` regenerates
   `plugins/gojo` and `.claude-plugin/marketplace.json`, which carry the package
   version, and `node tools/cli-docs.mjs` regenerates `docs/cli.md`. Commit both
   with the version bump.
4. **Run the gates locally.** `GOJO_RELEASE_GATE=1 bash tests/release-version.test.sh`
   and `bash tests/run.sh` (install `expect` first; three interactive prompt tests need it).
   Pull-request CI runs the suites on Ubuntu and macOS, plus a syntax job and a
   plugin validation job (`claude plugin validate --strict`). Local runs still
   matter for anything CI does not cover, such as the native Windows shim and
   the three interactive prompt tests when `expect` is missing.
5. **Merge to `main`.** The publish workflow runs on every push to `main` but
   only publishes when `package.json` names a version that is not on npm yet.
   It reruns the release gate, then (only for a version not yet on npm) runs
   the **plugin eval release gate** and the suites on Ubuntu, publishes with
   provenance, tags `vX.Y.Z` and creates the GitHub release. The eval gate
   calls a model, so it needs the `ANTHROPIC_API_KEY` repository secret, and it
   is capped at 5 USD with a pass threshold of 1.0 (every case must pass). Run
   `plugin-evals.yml` by hand beforehand if you want a wider look (two models,
   2 USD each, protected environment). The Homebrew formula is updated by
   the workflow only when a tap token is configured; otherwise the owner
   updates the formula with the new tag's source archive checksum by hand.
6. **Verify.** The npm dist-tag shows `X.Y.Z` (the registry can lag several
   minutes), `brew upgrade gojo` or `npm install -g @gouravb20/gojo` on a clean
   machine reports `gojo --version` as `X.Y.Z`, and `claude plugin update gojo@gojo`
   moves the plugin to the same version.
7. **Send the member note** (below) within the hour.
8. **Record the train** for the pilot ([measurement guide](pilot-measurement.md)):
   version, date, number of member-visible changes, whether any needed a
   migration.

## Member note

Short, plain text, no internal links that members outside the project cannot
open. Skip the note only when the train had no member-visible change; say so
in one line instead.

```text
Subject: gojo X.Y.Z

What changed for you
- <one line per member-visible change, most important first; at most five>

Action needed
- <exact command or edit, or "none">

Deprecations and removals
- <item> - use <replacement>; removal target <release>
  (or "none this week")

Known issues
- <issue and workaround, or "none">

Upgrade
- brew upgrade gojo, or npm install -g @gouravb20/gojo
- claude plugin update gojo@gojo if you use the plugin
- then run gojo doctor in your workspace; fix any FAIL before starting a task

Questions or problems: <where members report; the owner this week is NAME>
```

Rules for the note:

- Write what changes for the member, not what changed in the code.
- Never describe a flag, default or command as available unless it is in the
  released version and in the CHANGELOG entry.
- A Breaking or Removed item always appears under "Action needed" with the
  migration sentence from the CHANGELOG.
- A security-relevant change always names the section of SECURITY.md that was
  updated.

## Hotfix path

1. Branch from the released tag, fix, add the test that would have caught it.
2. A fix in an area covered by the [second-reviewer policy](review-policy.md)
   gets the second review before release, or under its exception clause
   within two working days after.
3. Release as the next patch version through steps 2 to 8 above, with the note
   marked as a fix.

## Provider smoke test

It is a manual step, worth doing before a train that changes `finish --apply`, pull-request lookup or cleanup:
dispatch `provider-smoke.yml` once per provider you support (GitHub and Azure
DevOps). It uses a disposable sandbox repository and the protected
`provider-smoke` environment, opens and closes one draft pull request, and
checks the resumable-apply and closed-pull-request behavior against the real
provider. The flow, the variables and secrets it needs, and the safety
confirmation are in [CI](../reference/ci.md#provider-smoke-test).

It has never been run against a live provider, and nothing triggers it
automatically. Treat the first dispatch as a trial of the smoke test itself:
expect to fix what it shows before its result counts as evidence about finish.
