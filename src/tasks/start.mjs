// `gojo start`: one command begins a change that spans several repositories.
// Everything is checked before anything is created; a failure rolls back what
// this run created and leaves no record, so re-running starts cleanly.
import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { workspaceDir } from '../core/workspace.mjs';
import { loadDomain } from '../domain/load.mjs';
import { readDomainLock } from '../domain/store.mjs';
import { lockIdentityProblems } from '../domain/lock.mjs';
import { fastForwardFetched } from '../repo-follow.mjs';
import { blockPush, DOCS_DIR, GOJO_BRANCH, GOJO_REF, gojoCheckout } from '../gojo-branch.mjs';
import { gitRefProblem, gitText } from '../core/git.mjs';
import { loadWorktreePolicy, taskDirectoryName } from '../worktrees/policy.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { mergeTarget } from '../worktrees/lifecycle.mjs';
import { baseChoiceNote, createTaskWorktree, declaredRef, removeTaskWorktree, topLevelRepos, worktreeDestination, worktreeSource } from '../worktrees/paths.mjs';
import { findWorktreeMarker } from '../worktrees/identity.mjs';
import { hooksState } from '../hooks/infra.mjs';
import { DOCS_KIND } from '../docs-sessions.mjs';
import { openDocsSession, printSession } from './docs-session.mjs';
import { resolveRef } from './refs.mjs';
import { TASK_ID_RE, assertOwnRecordFile, readTaskRecord, taskSlug, workItemOf, writeTaskRecord } from './record.mjs';
import { UserError } from '../errors.mjs';
import { cleanTitle, lookupWorkItemTitle } from './title.mjs';
import { fail, note, say, softly, warn } from '../cli/output.mjs';

/** A context directory gojo created holds only the generated README until it is used. */
function dropEmptyContext(contextDir) {
  let entries = [];
  try { entries = fs.readdirSync(contextDir); } catch { return; }
  if (entries.length === 1 && entries[0] === 'README.md') fs.rmSync(contextDir, { recursive: true, force: true });
}

/** gojo start <name> --docs: the docs session gojo docs starts, under the name given here. Claude is not opened. */
function startDocsTask(opts, ws, id) {
  if (opts.base || opts.lockedBase) fail('a docs session starts from the team branch of the workspace repository; leave out --base and --locked-base');
  if (opts.order) fail('--order does not apply to a docs session: it sends one pull request');
  const refs = (opts.repoFlags || []).flatMap((value) => String(value).split(',')).map((name) => name.trim()).filter(Boolean);
  const session = openDocsSession(ws, { id, refs, branch: opts.branch, scratch: Boolean(opts.scratch), title: opts.message || opts.title });
  if (opts.json) process.stdout.write(`${JSON.stringify(session.record, null, 2)}\n`);
  else printSession(ws, session);
  return session.record;
}

export function startTask(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const id = opts.positionals[0];
  if (!id || !TASK_ID_RE.test(id)) fail('usage: gojo start <work-item> [--repos group/repo,...] [--branch NAME] [--order LIST] [--json]');
  const known = readTaskRecord(ws, id);
  // Before 0.42.0 --docs meant the local gojo branch; such a task (docs: true) resumes without --local.
  if (known?.kind === DOCS_KIND && opts.local) fail(`task ${id} is a docs session; leave out --local, or use another name`);
  if (known?.kind === DOCS_KIND || (opts.docs && !opts.local && known?.docs !== true)) return startDocsTask(opts, ws, id);
  if (opts.scratch) fail('--scratch does not apply to a local docs task');
  const domain = loadDomain(ws);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const slug = taskSlug(id);
  assertOwnRecordFile(ws, slug); // before anything is created: the record is written last
  const branch = opts.branch || slug;
  const branchProblem = gitRefProblem(branch);
  if (branchProblem) fail(`branch '${branch}' ${branchProblem}`);

  const existing = known;
  if (existing && existing.branch !== branch) {
    fail(`task ${id} is already on branch ${existing.branch}; re-run with --branch ${existing.branch} to resume it`);
  }

  if (branch === GOJO_BRANCH || branch.startsWith(`${GOJO_BRANCH}/`)) fail(`branch '${branch}' is reserved for gojo's local docs branch; pass --branch`);
  if (opts.docs && (opts.base || opts.lockedBase)) fail(`--docs --local starts from the local ${GOJO_BRANCH} branch; it cannot be combined with --base or --locked-base`);
  if (opts.docs && existing && existing.docs !== true) fail(`task ${id} is a code task; use another task name for local docs`);
  const docs = Boolean(opts.docs || existing?.docs);

  // Which repositories: the names given (in merge order), else the record's.
  const requested = [...new Set((opts.repoFlags || [])
    .flatMap((value) => String(value).split(','))
    .map((name) => name.trim())
    .filter(Boolean))];
  if (!requested.length && existing?.repos?.length) requested.push(...existing.repos.map((r) => r.ref));
  if (!requested.length) fail('which repositories does this task touch? pass --repos group/repo,group/repo (gojo repo list shows what is declared)');

  // --order restates the merge order; it must name exactly the chosen repos.
  let order = requested;
  if (opts.order) {
    const names = opts.order.split(',').map((name) => name.trim()).filter(Boolean);
    const sorted = (list) => [...list].sort().join(',');
    if (sorted(names) !== sorted(requested)) fail(`--order must arrange the chosen repositories: ${requested.join(', ')}`);
    order = names;
  }

  const topLevel = topLevelRepos(ws, domain);
  // Check everything before creating anything: declared, cloned, policy,
  // branch and existing worktrees, and a stale lock.
  const lock = readDomainLock(ws, false);
  if (lock) {
    const problems = lockIdentityProblems(ws, domain, lock);
    if (problems.length) fail(`cannot create reproducible worktrees with a stale lock:\n  - ${problems.join('\n  - ')}`);
  }
  const plan = [];
  for (const name of order) {
    const ref = resolveRef(domain, name);
    const [group, repo] = ref.split('/');
    const source = worktreeSource(ws, domain, group, repo);
    if (!fs.existsSync(path.join(source, '.git'))) fail(`${ref}: ${source} is not cloned; run gojo sync first`);
    if (policy.repositoryGroups.length && !policy.repositoryGroups.includes(group)) fail(`${ref}: group ${group} is not allowed by worktree policy`);
    if (docs) {
      const state = gojoCheckout(source);
      if (!state) fail(`${ref}: the main clone has no local ${GOJO_BRANCH} branch checked out; run gojo repo branch ${ref} --apply first`);
      if (state.problem) fail(`${ref}: ${state.problem}`);
    }
    const dest = worktreeDestination(ws, domain, group, repo, branch, taskDirectoryName(branch, policy));
    // gojo finish --cleanup already removed this repository's worktree after
    // its PR merged: resuming the task keeps it finished instead of recreating it.
    const previous = existing?.repos?.find((r) => r.ref === ref);
    if (previous?.cleanedAt && !fs.existsSync(dest)) {
      plan.push({ ref, group, repo, source, dest, adopt: false, cleaned: true, adopted: null });
      continue;
    }
    const branchExists = spawnSync('git', ['-C', source, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' }).status === 0;
    if (fs.existsSync(dest)) {
      const there = gitText(dest, ['branch', '--show-current']);
      if (there !== branch) fail(`${ref}: ${dest} already exists on branch ${there || '(detached)'}; remove it or choose another branch`);
    } else if (branchExists) {
      fail(`${ref}: branch ${branch} already exists without a worktree; delete it (git -C ${source} branch -D ${branch}) or pass --branch`);
    }
    // An adopted worktree keeps the base its own marker recorded (gojo
    // worktree create, an earlier start): gojo finish compares against it.
    let adopted = null;
    if (fs.existsSync(dest)) {
      const common = gitText(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      const marker = common ? findWorktreeMarker(common, dest)?.marker : null;
      if (marker) {
        const target = mergeTarget(source, { group, repoName: repo, branch, from: { base: marker.base, baseRef: marker.base_ref },
          start: marker.base_commit, policy, declaredRef: declaredRef(domain, group, repo) });
        adopted = { base: target.base, baseRef: target.baseRef, baseCommit: target.commit };
      }
    }
    plan.push({ ref, group, repo, source, dest, adopt: fs.existsSync(dest), adopted });
  }

  // Create what is missing. A failure rolls back only what this run created.
  const created = [];
  try {
    for (const step of plan) {
      if (step.adopt || step.cleaned) continue;
      const result = createTaskWorktree(ws, domain, policy, topLevel, step.group, step.repo, branch, {
        taskId: id, base: docs ? GOJO_REF : opts.base, lockedBase: opts.lockedBase });
      created.push({ ...step, result });
      if (docs) blockPush(step.source, branch);
    }
  } catch (e) {
    for (const step of created) {
      try {
        // A docs branch starts at local commits that are on no remote: attest the untouched start commit.
        softly(() => removeTaskWorktree(step.source, step.dest, docs ? { providerMerged: { head: step.result.commit, branch } } : {}));
        dropEmptyContext(step.result.context);
      } catch (rollback) { warn(`${step.ref}: could not roll back its worktree: ${rollback.message}`); }
    }
    throw new UserError(`task ${id}: nothing was created - ${e.message}`);
  }

  // Creating the worktrees fetched origin; the followed main clones catch up to it.
  fastForwardFetched(ws, domain, created.map((step) => step.source));

  // The title: the one the user gave (-m or --title), else the one this task had,
  // else the work item's own when az or gh can read it.
  const workItem = workItemOf(domain, id);
  let title = cleanTitle(opts.message || opts.title) || existing?.title || null;
  if (!title) {
    title = lookupWorkItemTitle(workItem) || null;
    if (title) note(`title: ${title}`);
  }

  // The record is written last: a partial run leaves no record behind.
  const now = new Date().toISOString();
  const record = {
    ...existing,
    schema: 1, id, slug, branch,
    ...(docs ? { docs: true } : {}),
    title,
    workItem,
    status: existing?.status === 'merged' && plan.every((step) => step.cleaned)
      ? 'merged'
      : (existing?.status && existing.status !== 'merged' ? existing.status : 'active'),
    mergeOrder: plan.map((step) => step.ref),
    repos: plan.map((step) => {
      const previous = existing?.repos?.find((r) => r.ref === step.ref);
      const made = created.find((c) => c.ref === step.ref)?.result;
      const kept = { ...previous };
      // A worktree that exists again is live work: its old cleanup markers no longer apply.
      if (!step.cleaned) { delete kept.cleanedAt; delete kept.mergedPr; }
      return {
        ...kept,
        ref: step.ref,
        path: path.relative(ws, step.dest),
        base: made?.base ?? step.adopted?.base ?? previous?.base ?? null,
        baseRef: made?.baseRef ?? step.adopted?.baseRef ?? previous?.baseRef ?? null,
        baseCommit: made?.baseCommit ?? step.adopted?.baseCommit ?? previous?.baseCommit ?? null,
      };
    }),
    created: existing?.created || now,
    updated: now,
  };
  writeTaskRecord(ws, record);

  if (opts.json) { process.stdout.write(`${JSON.stringify(record, null, 2)}\n`); return record; }
  say(`task ${id} - branch ${branch}`);
  for (const step of plan) {
    const made = created.find((c) => c.ref === step.ref)?.result;
    note(`${step.ref}: ${step.dest}${made && !docs ? ` (from ${made.baseRef})` : ''}${step.adopt ? ' (existing worktree adopted)' : ''}${step.cleaned ? ' (already finished and cleaned up; not recreated)' : ''}`);
    const choice = made ? baseChoiceNote(step.ref, made) : '';
    if (choice) note(choice);
  }
  if (plan.length > 1) note(`merge order: ${plan.map((step) => step.ref).join(' -> ')}`);
  if (docs) note(`local docs task: edit ${DOCS_DIR}/ only (Markdown and Mermaid); gojo finish ${id} --apply puts it on the local ${GOJO_BRANCH} branch`);
  if (record.workItem?.url) note(`work item: ${record.workItem.url}`);
  const live = plan.filter((step) => !step.cleaned);
  if (live.length > 1) {
    const adds = live.slice(1).map((step) => ` --add-dir ${step.dest}`).join('');
    note(`start here, with the sibling worktrees added:\n  cd ${live[0].dest} && claude${adds}`);
  }
  if (!hooksState('user', ws)) warn('user-scope gojo hooks are not installed; sessions in these worktrees carry no guard or context (gojo hooks install --scope user)');
  return record;
}
