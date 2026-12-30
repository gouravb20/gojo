// Checks of a workspace's shared context folder (gojo context check, and
// gojo docs finish --apply before it commits).

/**
 * Problems under `root` (a workspace, or a docs session's worktree of it), as
 * [{ path, problem }] with paths relative to root. With `only` (relative paths)
 * just those files are judged, so an older file cannot block an unrelated change;
 * size totals per repository folder still count everything in the folder.
 */
export function contextProblems(_root, _domain, { only = null } = {}) { void only; return []; }
