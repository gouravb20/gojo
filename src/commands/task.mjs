import fs from 'node:fs';
import { cmdWikiOrArtifacts } from '../services/outputs.mjs';
import { cleanupTaskWorktrees, startTaskWorktrees, TASK_STATE_COMMANDS, taskContext, taskLine, tasksGit, tasksRepoDir, taskWorktreeStatus } from '../tasks/state.mjs';
import { fail, invocation, note, say, warn } from '../cli/output.mjs';
import { withFileLock } from '../core/files.mjs';
import { UserError } from '../errors.mjs';
import { declaredRepositories } from '../domain/load.mjs';
import { artifactsBranch } from '../domain/workspace-git.mjs';
import { spawnSync } from 'node:child_process';
import { gitText, maskTextUrls, repositoryDirty } from '../core/git.mjs';
export async function run(opts) {
  const [sub = 'list', ...args] = opts.positionals;
  // Deprecated: said once per run on stderr (also for --json, which keeps stdout clean).
  warn('gojo task is deprecated and will be removed in 0.40.0; use gojo start, gojo status and gojo finish for cross-repo work (existing task files are not deleted or migrated)');
  if (sub === 'repo') { opts.positionals = args; return cmdWikiOrArtifacts('tasks', opts); }
  const T = await import('../tasks.mjs');
  const ctx = taskContext(opts);
  const guard = (fn) => { try { return fn(); } catch (e) { return fail(e.message); } };
  const locked = (fn) => withFileLock(ctx.lockFile, fn);
  const load = () => {
    const { tasks, problems } = T.loadTasks(ctx.roots);
    for (const problem of problems) warn(`skipped unreadable task ${problem}`);
    return tasks;
  };

  if (sub === 'add') {
    const title = args.join(' ').trim();
    if (!title) fail('usage: gojo task add <title> [--scope S] [--repo group/repo] [--parent ID]');
    return locked(() => guard(() => {
      const tasks = load();
      const scope = T.normalizeScope(opts.scope || (ctx.domain ? 'mine' : 'user'));
      const repos = (opts.repoFlags || []).map(T.assertRepoRef);
      if (scope === 'repo') {
        if (repos.length !== 1) throw new UserError('a repo task names exactly one repository (--repo group/repo)');
        const declared = declaredRepositories(ctx.domain).some((r) => r.path === `${ctx.domain.repositories.root}/${repos[0]}`);
        if (!declared) throw new UserError(`${repos[0]} is not a repository declared in domain.json`);
      }
      const parentTask = opts.parent ? T.resolveTask(tasks, opts.parent) : null;
      const parent = parentTask?.id;
      if (parentTask && ['workspace', 'repo'].includes(scope) && ['mine', 'user'].includes(parentTask.scope)) {
        warn(`parent ${parentTask.id} is a ${parentTask.scope} task and is not published with this ${scope} task`);
      }
      const now = new Date().toISOString();
      const task = {
        id: T.newTaskId(new Set(tasks.map((t) => t.id))), title, scope, state: 'in-discovery', parent, assignee: ctx.username,
        repos, created: now, updated: now, source: 'local', body: opts.body || '',
        history: [{ state: 'in-discovery', at: now, by: ctx.username }] };
      T.writeTask(ctx.roots, task);
      say(`created ${task.id} (${scope}, in-discovery): ${title}`);
    }));
  }

  if (sub === 'list') {
    return guard(() => {
      const scope = opts.scope ? T.normalizeScope(opts.scope) : null;
      if (opts.state) T.assertState(opts.state);
      if (opts.repoFlags?.length) T.assertRepoRef(opts.repoFlags[0]);
      const shown = T.filterTasks(load(), { assignee: opts.all ? null : ctx.username, scope, repo: opts.repoFlags?.[0] || null, state: opts.state || null })
        .sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
      if (opts.json) { process.stdout.write(`${JSON.stringify(shown.map(({ file, ...t }) => t), null, 2)}\n`); return; }
      if (!shown.length) { note(opts.all ? 'no tasks' : `no tasks assigned to ${ctx.username} (--all shows everyone's)`); return; }
      for (const line of opts.tree ? T.treeLines(shown, taskLine) : shown.map(taskLine)) process.stdout.write(`${line}\n`);
    });
  }

  if (sub === 'show') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task show <id>'));
      process.stdout.write(`${fs.readFileSync(task.file, 'utf8')}`);
      if (task.sharedAs) note(`shared as ${task.sharedAs}; the workspace copy is the live task`);
      note(`file: ${task.file}`);
    });
  }

  if (sub in TASK_STATE_COMMANDS || sub === 'move') {
    const ref = args[0] || fail(`usage: gojo task ${sub} <id>${sub === 'move' ? ' <state>' : ''}`);
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      const to = sub === 'move' ? T.assertState(args[1] || fail('usage: gojo task move <id> <state>')) : TASK_STATE_COMMANDS[sub];
      if (sub === 'start' && task.state === 'blocked') throw new UserError('this task is blocked; use gojo task unblock');
      if (sub === 'unblock' && task.state !== 'blocked') throw new UserError(`only a blocked task can be unblocked (this one is ${task.state})`);
      const wantTrees = sub === 'start' && Boolean(opts.worktrees || opts.repoFlags?.length);
      // `start --worktrees` on a task that already works only adds the missing worktrees.
      const resume = wantTrees && task.state === 'working';
      let next = resume ? { ...task } : T.applyTransition(task, to, { by: ctx.username, reason: opts.reason, tasks });
      if (wantTrees) next = startTaskWorktrees(ctx, T, next, opts);
      T.writeTask(ctx.roots, next);
      if (!resume) say(`${task.id}: ${task.state} -> ${to}`);
      if (sub === 'done' && opts.cleanup) cleanupTaskWorktrees(ctx, next);
      const open = to === 'dropped' ? T.openChildren(task, tasks) : [];
      if (open.length) warn(`${open.length} child task(s) stay open: ${open.map((t) => t.id).join(', ')}`);
    }));
  }

  if (sub === 'note') {
    const [ref, ...words] = args;
    const text = words.join(' ').trim();
    if (!ref || !text) fail('usage: gojo task note <id> <text>');
    return locked(() => guard(() => {
      const task = T.resolveTask(load(), ref);
      const body = String(task.body || '').replace(/\s+$/, '');
      const heading = /^## Notes\s*$/m.test(body) ? '' : `${body ? '\n\n' : ''}## Notes\n`;
      const entry = `- ${new Date().toISOString().slice(0, 10)} ${ctx.username}: ${text.replace(/\s*\n\s*/g, ' ')}`;
      T.writeTask(ctx.roots, { ...task, body: `${body}${heading}${heading ? '' : '\n'}${entry}\n`, updated: new Date().toISOString() });
      note(`noted on ${task.id}`);
    }));
  }

  if (sub === 'status') {
    return guard(() => {
      const task = T.resolveTask(load(), args[0] || fail('usage: gojo task status <id> [--json]'));
      const info = taskWorktreeStatus(ctx, task);
      if (opts.json) { const { file, body, ...rest } = task; process.stdout.write(`${JSON.stringify({ ...rest, branch: task.branch || task.id, worktrees: info }, null, 2)}\n`); return; }
      say(`${task.id} ${task.state} (${task.scope}): ${task.title}`);
      if (!info.length) note('no repositories on this task (gojo task start <id> --repo group/repo)');
      for (const w of info) {
        note(`${w.repo.padEnd(32)} ${w.exists ? `${w.branch || '(detached)'}${w.dirty ? '  uncommitted changes' : ''}${w.unpushed ? `  ${w.unpushed} unpushed` : ''}  ${w.path}` : 'no worktree yet'}`);
      }
    });
  }

  if (sub === 'share') {
    const ref = args[0] || fail('usage: gojo task share <id>');
    return locked(() => guard(() => {
      const tasks = load();
      const task = T.resolveTask(tasks, ref);
      if (task.state === 'dropped') throw new UserError('cannot share a dropped task');
      if (task.scope !== 'mine') throw new UserError(`only a user+workspace (mine) task can be shared; ${task.id} is ${task.scope}`);
      if (task.sharedAs) throw new UserError(`${task.id} was already shared as ${task.sharedAs}`);
      const now = new Date().toISOString();
      const copy = {
        ...task, id: T.newTaskId(new Set(tasks.map((t) => t.id))), scope: 'workspace', created: now, updated: now,
        parent: tasks.some((t) => t.id === task.parent && t.scope === 'workspace') ? task.parent : undefined,
        sharedAs: undefined, history: [...(task.history || []), { state: task.state, at: now, by: ctx.username }] };
      if (task.parent && !copy.parent) {
        warn(`parent ${task.parent} is not in the workspace tier; the shared copy has no parent (share the parent first, then link it)`);
      }
      T.writeTask(ctx.roots, copy);
      T.writeTask(ctx.roots, { ...task, sharedAs: copy.id, updated: now });
      say(`shared ${task.id} as ${copy.id} in the workspace tier (commit it on the team branch)`);
      note(`${task.id} stays as your private record and now points at ${copy.id}; work on ${copy.id}`);
    }));
  }

  if (sub === 'save' || sub === 'land') {
    return locked(() => {
      const dir = tasksRepoDir(ctx);
      const branch = tasksGit(dir, ['symbolic-ref', '-q', '--short', 'HEAD'], 'tasks repository is on a detached HEAD');
      if (branch !== ctx.username) fail(`the tasks repository is on ${branch}, not your branch ${ctx.username}; run gojo sync`);
      const team = artifactsBranch(dir, ctx.domain.tasks.ref) || fail('cannot tell the tasks default (team) branch; set tasks.ref');
      if (sub === 'save') {
        tasksGit(dir, ['add', '-A'], 'git add failed');
        const staged = spawnSync('git', ['-C', dir, 'diff', '--cached', '--quiet'], { encoding: 'utf8' }).status !== 0;
        if (staged) {
          tasksGit(dir, ['commit', '--no-verify', '-q', '-m', opts.message || 'tasks: update'], 'git commit failed');
          say(`saved tasks on ${branch}`);
        } else note('nothing to save');
        if (opts.push) { tasksGit(dir, ['push', '-u', 'origin', branch], 'push failed'); say(`pushed ${branch} to origin`); }
        return;
      }
      if (repositoryDirty(dir)) fail('uncommitted task changes; run gojo task save first');
      const hasOrigin = Boolean(gitText(dir, ['remote', 'get-url', 'origin']));
      if (hasOrigin) {
        const f = spawnSync('git', ['-C', dir, 'fetch', '-q', 'origin', '--prune'], { encoding: 'utf8' });
        if (f.status !== 0) warn(`could not fetch the tasks repository: ${maskTextUrls((f.stderr || '').trim().slice(-200))}`);
      }
      tasksGit(dir, ['switch', '-q', team], `could not switch to ${team}`);
      // fail() exits without running finally; soft errors let the restore below always run.
      let problem = null;
      invocation.softErrors = true;
      try {
        if (hasOrigin && gitText(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${team}`])) {
          tasksGit(dir, ['merge', '--ff-only', '-q', `origin/${team}`], `${team} has diverged from origin/${team}; resolve it in ${dir}`);
        }
        const merged = spawnSync('git', ['-C', dir, 'merge', '--no-edit', '-q', branch], { encoding: 'utf8' });
        if (merged.status !== 0) {
          spawnSync('git', ['-C', dir, 'merge', '--abort'], { encoding: 'utf8' });
          fail(`merging ${branch} into ${team} conflicts; resolve it in ${dir}: ${(merged.stdout || merged.stderr || '').trim().slice(-200)}`);
        }
        say(`landed ${branch} on ${team}`);
        if (opts.push) { tasksGit(dir, ['push', 'origin', team], 'push failed'); say(`pushed ${team} to origin`); }
      } catch (e) {
        problem = e.message;
      } finally {
        invocation.softErrors = false;
        spawnSync('git', ['-C', dir, 'switch', '-q', branch], { encoding: 'utf8' });
        spawnSync('git', ['-C', dir, 'merge', '--ff-only', '-q', team], { encoding: 'utf8' });
      }
      if (problem) fail(problem);
    });
  }

  return fail(`unknown task subcommand: ${sub} (add|list|show|init|start|block|unblock|done|drop|move|share|save|land|repo)`);
}
