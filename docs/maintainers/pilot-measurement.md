# Pilot measurement guide

How to tell, from real use, whether gojo is ready for more people and for 1.0.
Numbers come from files already on each member's machine and from a short
weekly conversation. gojo has no usage telemetry and sends nothing anywhere:
`gojo metrics` reads the local files only and prints counts, rates and
durations, and each member reports those figures themselves. Share counts and
ratios, not task titles, repository names or credentials.

## Start with `gojo metrics`

`gojo metrics [--json] [--since YYYY-MM-DD]` (a maintainer command, listed by
`gojo help --maintainer`) summarizes one workspace from its local task records
and the local guard-block counter. It is read-only and offline: no provider
call, no network, nothing written, and no task id, title, user name, URL,
branch or repository name in the output. `--since` keeps tasks created on or
after that UTC date and guard blocks from then on; tasks with no usable date
are excluded and counted. The JSON carries `schema: 1`.

| Section | What it reports |
|---|---|
| `tasks` | total, count per lifecycle state (`active`, `partially-published`, `in-review`, `partially-cleaned`, `merged`), cross-repo count and share |
| `repositories` | total, published, with a pull request, merged, cleaned |
| `apply` | `finish --apply` attempts and failures, failure rate, tasks with repeated mutating applies and the repeat-apply rate (`tasksRepeated`, `repeatApplyRate`). Repeated mutating applies are mutating applies after a task's first, including retries and review fixes; they are not a count of interrupted-run recovery. Older records that stored the counter as `activity.resumes` still count. Only tasks whose record holds the counters are included; the rest are counted as `tasksWithoutCounters` |
| `pullRequests` | pull requests the records hold, plus create attempts and successes where counters exist |
| `cleanup` | merged repositories (including merges gojo observed for a kept worktree), how many are cleaned, the completion ratio, tasks fully cleaned |
| `timing` | median hours from start to first pull request and from start to the provider-reported merge, with how many tasks had both timestamps |
| `guard` | guard blocks and a count per fixed category (`main-clone-write`, `main-clone-git`, `main-clone-remove`, `credentials`, `env-export`, `destructive`, `guard-failure`, `other`) |

The guard counter is a local file in gojo's state directory, one line per
denial: the time, the tool name and the category, never the command, path or
reason (see the write inventory in [SECURITY.md](../../SECURITY.md)). It keeps
the newest 1000 entries per workspace. Merge detection comes from what `finish`
recorded earlier; `gojo metrics` never asks the provider. A `finish --cleanup`
attempt records a merge the provider reports at the worktree's current commit,
including for a repository whose worktree it keeps, so cleanup completion
counts merged-but-kept repositories once gojo has observed the merge. A task
whose pull request merged but that no `finish --cleanup` has checked since
still lacks merge data and reads as in review. Each machine reports its own workspaces; there is no
shared roll-up.

## What each member's machine already records

| Source | Where | What it tells you |
|---|---|---|
| Task record | `<workspace>/.gojo/context/tasks/<task>.json`, one per `gojo start` task | `created` and `updated` timestamps (ISO 8601), `status` (`active`, then `merged` once every repository is cleaned up), per repository `cleanedAt`, the provider-observed merge (`mergedPr`, `finish.mergedAt`) that `finish --cleanup` recorded, and the pull request links `finish --apply` recorded |
| Status | `gojo status --json`, `tasks.active` | tasks still open on this machine, including ones whose pull requests merged long ago |
| Finish plan and result | `gojo finish <task> --json`, with `--cleanup --json` for the cleanup result | per repository status and blockers; `removed`, `kept` (with the reason) and `taskStatus` for cleanup |
| Merged leftovers | `gojo worktree prune --merged` (a dry run: it lists, and removes only with `--apply`) | clean worktrees whose commits all reached the declared branch but that still exist |
| Hook errors | `<state>/hook-errors.log` (default state dir `~/.local/share/gojo`) and the warning `gojo doctor` prints for entries from the last 7 days | hooks that failed. This is not a count of guard blocks |
| Guard blocks | the guard-block counter under `<state>/guard-blocks/`, read through `gojo metrics` | how often a guard denied a tool call, by category. Whether a block was correct still needs the member's answer |

To list a machine's task timestamps in one go:

```sh
node -e 'for (const f of process.argv.slice(1)) { const r = JSON.parse(require("fs").readFileSync(f, "utf8")); console.log([r.status, r.created, r.updated, r.repos.map((x) => x.cleanedAt || "-").join(",")].join("\t")); }' .gojo/context/tasks/*.json
```

Task records are local to one machine and one workspace; there is no shared
roll-up. The pilot lead collects them from members once a week (a paste of the
output above is enough).

## Measures

**1. Task timestamps.** `gojo metrics` gives the median start to first
pull request and start to merge; for the per-task view, for each task: start (`created`), last change
(`updated`) and, per repository, `cleanedAt`. Report the median and the
slowest of `cleanedAt - created` for tasks finished that week. The time a pull
request took to merge lives in the Git provider, linked from the record's
pull request entries; use it to tell a slow merge from a slow cleanup.

**2. Clean finish rate.** A task has a clean finish when, with no manual Git
work outside gojo, its plan reached `--apply` without a blocker on the first
attempt, and `--cleanup` ended with `taskStatus` `merged` and an empty `kept`
list. Rate = clean finishes / tasks finished that week. Every task that was not
a clean finish gets one reason from this list, taken from the plan's blockers,
the apply's failure or the cleanup's `kept` reasons: dirty worktree, unpushed
commits, a declared test failed, diverged
branch, provider tool missing or failing, pull request still open, task
abandoned, other. The reasons matter more than the rate.

**3. Merged worktree cleanup.** For each task whose pull requests merged that
week, was `gojo finish <task> --cleanup` run, and how many days after the
merge? Also count the entries `gojo worktree prune --merged` lists (dry run)
and the tasks in `gojo status --json` `tasks.active` whose pull requests have
merged. Both should be zero after the member's weekly cleanup.

**4. Guard blocks.** `gojo metrics` counts denials by category; it cannot say
whether a block was right. Ask the member about each one (an edit or git write
in a read-only main clone, a read of the credential store or the gateway token
file), and note whether it was

- **correct**: the agent really was about to write where it must not, or
- **a false positive**: the guard stopped legitimate work, or its message did
  not tell the member what to do next.

A rising `guard-failure` count means a hook errored and failed closed; check
`hook-errors.log`. Also count `hook-errors.log` entries and any `gojo doctor`
hook warning. The
numbers that matter are false positives and hook errors; correct blocks are
the guard doing its job.

## Starting thresholds

These feed the 1.0 criteria ([section 6](one-point-oh.md#6-proven-in-use)) and
are the maintainers' proposal; change them in a pull request.

| Measure | Healthy |
|---|---|
| Clean finish rate | 80 percent or more of tasks finished in the week |
| Merged worktree cleanup | at least 90 percent of merged tasks cleaned within seven days; no worktree left that `gojo worktree prune --merged` would remove for more than a week |
| Guard false positives | no more than one per member per week; none unexplained |
| Hook errors | none in the log for the week |

## Weekly maintainer questions

Ask every pilot member, in this order, and write the answers next to the
numbers:

1. What did you start, and what did you finish, with `gojo start` and
   `gojo finish` this week? Anything you did by hand instead, and why?
2. Did any `gojo finish` plan block you? What did it say, and was the fix
   obvious from the message?
3. After your pull requests merged, did you run `gojo finish <task> --cleanup`?
   What did it keep, and why?
4. Did a guard stop you or your agent? Was it right? What would have made the
   message clearer?
5. Did `gojo doctor` show anything you did not understand, or anything you
   ignored?
6. Did the new gojo release change something you had to react to? Was the
   member note enough?
7. What did you do that was slower than before gojo?
8. What did you avoid doing in gojo because you did not trust it, and
   what would change that?

## Reading the results

- Review the numbers at the weekly [release train](release-train.md); an
  unplanned Breaking entry or an off-train fix resets the four-train window the
  [1.0 criteria](one-point-oh.md#6-proven-in-use) require.
- One member's bad week is a question to ask, not a trend. Two members hitting
  the same blocker is a bug or a documentation gap: file it and name it in the
  next member note.
- Keep the weekly table in the pilot's own tracker, not in this repository,
  because it names people and tasks. This page only defines the measures.
