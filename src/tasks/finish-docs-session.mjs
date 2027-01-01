// gojo docs finish, and gojo finish for a docs session: commit the docs in the
// session's worktree of the workspace repository, then push the branch and open
// one pull request through the same plan, apply and cleanup as every other task.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shellQuote } from '../new-setup.mjs';
import { contextProblems } from '../context-check.mjs';
import { isWithin, realpathLoose } from '../core/paths.mjs';
import { gitAnswer, maskDeepUrls, maskTextUrls } from '../core/git.mjs';
import { contextSource, isContextFile } from '../docs-rules.mjs';
import { WORKSPACE_REF } from '../docs-sessions.mjs';
import { loadDomain } from '../domain/load.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
import { removeTaskWorktree, worktreeSource } from '../worktrees/paths.mjs';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { removeScratchWorktree } from '../worktrees/scratch.mjs';
import { homeOf, isOpenSession, sessionDomain, sessionRefs, sessionWorktree, starterReadme, withStartLock } from './docs-session.mjs';
import { applyFinishPlan } from './finish-apply.mjs';
import { cleanupFinishedTask, providerAttestation, whyKept } from './finish-cleanup.mjs';
import { baseBranch, buildFinishPlan } from './finish-plan.mjs';
import { committedMarkers, concludeMerge, cutOffRename, dropStartedBranch, lookAtOrigin, lostDocs, mergeHelp, mergeOrigin, openMerge, originSaid, ownsPullRequest, renameBranch, settleRename, strayCommits, teamConflicts, unmarked } from './docs-branch.mjs';
import { applyHarvest, excludePatterns, planHarvest, toCopy, unsentDocs } from './harvest.mjs';
import { readTaskRecord, withTaskApplyLock, writeTaskRecord } from './record.mjs';

const git = (cwd, args) => spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const fields = (cwd, args, label) => {
  const r = git(cwd, args);
  if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.error?.message || '').trim()).slice(-400)}`);
  return (r.stdout || '').split('\0').filter(Boolean);
};
const shown = (file) => JSON.stringify(file).slice(1, -1);
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/**
 * What a session changed compared with the team branch it will be merged into:
 *   files    [{ status: A|M|D, path }], committed and uncommitted together
 *   pending  paths that are not committed yet
 *   problems why they cannot be sent
 *   warnings worth a word, no reason to stop: links between the docs that lead nowhere
 *   ignored  docs in the context folder that .gitignore keeps out of every commit
 * `asIs`: the user wants files both sides changed as they are in the folder now (-y).
 * A README.md gojo wrote and nobody edited is a file like any other, unless
 * there is nothing else: then `starters` names them and there is nothing to send.
 */
function sessionChanges(domain, record, worktree, origin, asIs) {
  const own = sessionDomain(domain, worktree);
  const source = contextSource(own);
  const inside = (file) => file.startsWith(`${source}/`);
  const status = fields(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], 'could not read Git status')
    .map((line) => ({ code: line.slice(0, 2), path: line.slice(3) }));
  const home = homeOf(record);
  // Not the recorded base: after merging the team branch into the session, its files are not this session's.
  // With a merge open, what the other side already took from the team branch is not this session's either.
  const merge = openMerge(worktree, record.branch);
  const team = `refs/remotes/origin/${baseBranch(home.baseRef)}`;
  const base = (gitAnswer(worktree, ['rev-parse', '--verify', '-q', team]) && gitAnswer(worktree, ['merge-base', team, 'HEAD', ...(merge ? ['MERGE_HEAD'] : [])])) || home.baseCommit;
  const diff = fields(worktree, ['diff', '--no-ext-diff', '--name-status', '-z', '--no-renames', base, '--'], 'could not compare with the team branch');
  const files = [];
  for (let i = 0; i + 1 < diff.length; i += 2) files.push({ status: diff[i][0], path: diff[i + 1] });
  for (const { code, path: file } of status) if (code === '??') files.push({ status: 'A', path: file });
  // An unmerged file is listed twice, as U and as what it is now.
  for (const file of new Set(files.filter((f) => f.status === 'U').map((f) => f.path))) {
    const last = files.findLastIndex((f) => f.path === file);
    files.splice(0, files.length, ...files.filter((f, i) => f.path !== file || i === last));
    files.find((f) => f.path === file).status = fs.existsSync(path.join(worktree, file)) ? 'M' : 'D';
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));

  const problems = [];
  if (merge && !merge.origin) problems.push(`somebody started a merge in ${worktree}; whoever did finishes it there with git commit, or stops it with git merge --abort`);
  else if (merge) {
    if (asIs) merge.undecided = [];
    if (merge.marked.length || merge.undecided.length) problems.push(`the merge with origin/${record.branch} is not resolved: ${mergeHelp(merge, worktree, record.branch, applyCommand(record))}`);
  }
  // A file outside that is the same on origin was sent by somebody else, who may.
  const theirs = merge ? 'MERGE_HEAD' : origin.pushed && origin.tip;
  const ours = theirs && new Set(fields(worktree, ['diff', '--no-ext-diff', '--name-only', '-z', '--no-renames', theirs, '--'], 'could not compare with origin'));
  const outside = [...new Set([...files, ...status.filter((s) => !theirs || s.code === '??' || ours.has(s.path))].map((f) => f.path)
    .filter((file) => !inside(file) && (!theirs || ours.has(file) || status.some((s) => s.code === '??' && s.path === file))))];
  if (outside.length) {
    problems.push(`only files in ${source}/ can be sent, but these changed too: ${outside.slice(0, 5).map(shown).join(', ')}${outside.length > 5 ? ` and ${outside.length - 5} more` : ''}; undo them in ${worktree}`);
  }
  const present = files.filter((f) => f.status !== 'D' && inside(f.path)).map((f) => f.path);
  const warnings = [];
  // What is the same on origin was sent already, by a teammate or before a rule was new: stopping here protects nothing.
  const sentAlready = (file) => Boolean(theirs) && !ours.has(file) && !status.some((s) => s.code === '??' && s.path === file);
  const below = (place) => present.filter((file) => file === place || file.startsWith(`${place}/`));
  for (const found of present.length ? contextProblems(worktree, own, { only: present }) : []) {
    const text = `${shown(found.path)}: ${found.problem}`;
    if (found.problem.startsWith('broken link: ')) warnings.push(text);
    else if (below(found.path).length && below(found.path).every(sentAlready)) warnings.push(`${text}; it is on origin/${record.branch} already, so this does not stop you`);
    else problems.push(text);
  }
  const markers = merge ? [] : committedMarkers(worktree, present.filter((file) => !sentAlready(file)));
  if (markers.length) problems.push(`${few(markers)}: the lines with <<<<<<< and >>>>>>> of a conflict are still there; keep the text that is right and remove them`);
  if (!merge) problems.push(...strayCommits(worktree, record, origin, source));

  const starters = new Map(record.docsRepos.map((r) => [`${r.docs}/README.md`, starterReadme(r.ref)]));
  const untouched = files.filter((f) => f.status === 'A' && starters.has(f.path) && read(path.join(worktree, f.path)) === starters.get(f.path)).map((f) => f.path);
  const onlyStarters = files.length === untouched.length && status.every((s) => s.code === '??');
  const groups = record.docsRepos.map((r) => ({ ref: r.ref, folder: r.docs, files: [] }));
  const others = { ref: null, folder: source, files: [] };
  for (const file of files.filter((f) => inside(f.path))) {
    const group = groups.find((g) => file.path.startsWith(`${g.folder}/`));
    (group || others).files.push({ status: file.status, path: group ? file.path.slice(group.folder.length + 1) : file.path });
  }
  const ignored = fields(worktree, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', source], 'could not list ignored files').filter(isContextFile);
  return { source, files, pending: onlyStarters ? [] : status.map((s) => s.path), starters: onlyStarters ? untouched : [], problems, groups: [...groups, others], ignored, warnings, merge };
}

const NO_HARVEST = { files: [], problems: [], warnings: [] };
const NO_CHANGES = { source: null, files: [], pending: [], starters: [], problems: [], groups: [], ignored: [], warnings: [], merge: null };
const applyCommand = (record) => `gojo docs finish ${shellQuote(record.id)} --apply`;
const resumeCommand = (record) => (record.id === record.slug ? `gojo docs ${sessionRefs(record).join(',')} --name ${record.id}` : `gojo start ${shellQuote(record.id)}`);
const few = (list) => `${list.slice(0, 5).map(shown).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}`;

/** The session's plan: the shared finish plan with the state of its files. `origin` is what lookAtOrigin said in this run. */
function build(opts, ws, id, origin) {
  const record = readTaskRecord(ws, id);
  const worktree = sessionWorktree(ws, record);
  const domain = loadDomain(ws);
  // Killed half-way, or still running: there is nothing to judge yet, and gojo docs completes it.
  const interrupted = Boolean(record.starting) && isOpenSession(record);
  const live = !interrupted && fs.existsSync(path.join(worktree, '.git')) && isOpenSession(record);
  const changes = live ? sessionChanges(domain, record, worktree, origin, Boolean(opts.yes)) : NO_CHANGES;
  const exclude = excludePatterns(opts.exclude);
  const harvest = live ? planHarvest(ws, record, exclude) : NO_HARVEST;
  // --exclude names an ignored doc by its place in the repository's docs folder, or by its whole path.
  const folderOf = (file) => record.docsRepos.find((r) => file.startsWith(`${r.docs}/`))?.docs || changes.source;
  changes.ignored = changes.ignored.filter((file) => !exclude.matches(file.slice(folderOf(file).length + 1), file));
  for (const glob of live ? exclude.unused() : []) harvest.problems.push(`--exclude ${JSON.stringify(glob)} matches no doc that is new or changed in a scratch worktree and no ignored doc in the docs folders`);
  // What --apply is going to copy counts as work to send. Cleanup sends nothing: there, unsent files only keep the scratch worktree.
  const copies = opts.cleanup ? 0 : toCopy(harvest).length;
  const plan = buildFinishPlan({ ...opts, workspacePath: ws, positionals: [id] }, { docs: { pending: changes.pending.length + copies, summary: changes.groups, pushed: origin.pushed, ownsPr: ownsPullRequest(ws, record, origin), sentHead: homeOf(record).sentHead || null, lostDocs: (pr) => lostDocs(ws, record, pr) } });
  const [row] = plan.repositories;
  // Cleanup sends nothing: whether the merged or empty session may go is decided by its commits and files, not by what could be sent.
  if (!opts.cleanup) row.problems.push(...changes.problems, ...harvest.problems);
  row.warnings.push(...harvest.warnings, ...changes.warnings);
  const undecided = new Set(changes.merge?.undecided.map(({ file }) => file));
  for (const file of unmarked(changes.merge).filter((name) => !undecided.has(name))) row.warnings.push(`${shown(file)} was changed on both sides; the version in the folder now is the one that is sent (git show origin/${record.branch}:${shown(file)} has the other)`);
  if (interrupted) {
    const missing = !fs.existsSync(worktree);
    Object.assign(row, { status: 'blocked', actions: [], warnings: [], problems: [`the start of this session was interrupted, or is still running; complete it with ${resumeCommand(record)}${missing ? `, or drop it with gojo docs finish ${shellQuote(record.id)} --cleanup` : ''}`] });
    plan.actions = [];
  }
  if (!opts.cleanup && row.trusted && !interrupted && !changes.merge && row.aheadBase && row.status !== 'merged') {
    const both = teamConflicts(worktree, record);
    if (both.length) row.warnings.push(`${baseBranch(row.baseRef)} on origin changed ${few(both)} too, so the pull request has a conflict; a person has to merge origin/${baseBranch(row.baseRef)} into ${record.branch}`);
  }
  if (origin.state === 'unknown' && !interrupted) (opts.cleanup ? row.warnings : row.problems).push(origin.reason);
  for (const action of origin.foreign ? row.actions : []) if (action.type === 'push') action.command = `git -C ${shellQuote(worktree)} push -u origin ${shellQuote(origin.next)}`;
  if (!opts.cleanup && !row.unreadable && row.actions.some((action) => action.type === 'manual-pr')) {
    row.problems.push(`gojo opens pull requests on GitHub and Azure DevOps only; commit and push ${record.branch} in ${worktree} yourself, then open the pull request against ${baseBranch(row.baseRef)}`);
  }
  if (changes.ignored.length) row.warnings.push(`ignored by the workspace's .gitignore, so not sent: ${few(changes.ignored)}`);
  plan.problems = [...row.problems];
  plan.warnings = [...row.warnings];
  plan.ok = !plan.problems.length;
  if (!plan.ok && row.status !== 'cleaned') row.status = 'blocked';
  plan.docs = {
    repositories: changes.groups.filter((g) => g.ref || g.files.length),
    harvest: harvest.files.map(({ ref, source, target, state }) => ({ ref, source, target, state })),
    ignored: changes.ignored,
    // With nothing new to send, a branch somebody else has now is no matter of this session.
    branch: origin.foreign && row.actions.some((action) => action.type === 'push') ? { name: record.branch, taken: true, next: origin.next } : { name: record.branch, taken: false },
    nothingToSend: live && nothingToSend(row),
    interrupted,
  };
  return { record, worktree, domain, changes, harvest, plan, row };
}

/** No commit, no changed file and no pull request: the session holds nothing but what gojo put there. */
const nothingToSend = (row) => row.trusted && !row.toCommit && row.aheadBase === 0 && !row.unpushed && !row.pr && !row.problems.length;

const HARVEST_TEXT = { copy: 'copy', excluded: 'left out', blocked: 'BLOCKED' };
const FILE_TEXT = { A: 'new', M: 'changed', D: 'removed', T: 'changed' };

const nothingText = (changes) => (changes.ignored.length ? 'nothing to send: the only docs here are ignored by .gitignore'
  : `nothing to send: no docs were written yet${changes.starters.length ? ' (only the README.md gojo created)' : ''}`);

function printPlan({ record, changes, plan, row }) {
  say(`docs session ${record.id} - dry run; nothing is committed, pushed or removed`);
  note(`repositories: ${sessionRefs(record).join(', ')}`);
  if (row.status === 'cleaned') { note('this session is finished and its worktree is removed'); return; }
  if (plan.docs.interrupted) { note(`BLOCKED: ${row.problems[0]}`); return; }
  for (const group of plan.docs.repositories) {
    note(`${group.ref || 'other context files'}: ${group.files.length ? `${group.files.length} changed file(s) in ${group.folder}/` : 'no changes'}`);
    for (const file of group.files) note(`  ${FILE_TEXT[file.status] || file.status}  ${shown(file.path)}`);
  }
  for (const { ref } of record.docsRepos.filter((r) => r.scratchBase)) {
    const found = plan.docs.harvest.filter((file) => file.ref === ref && file.state !== 'sent');
    note(`${ref}, scratch worktree: ${found.length ? 'docs written there' : 'no other docs'}`);
    for (const file of found) note(`  ${HARVEST_TEXT[file.state]}  ${shown(file.source)}${file.state === 'copy' ? ` -> ${shown(file.target)}` : ''}`);
  }
  note(`workspace repository: ${row.provider.kind === 'other' ? 'a Git host gojo cannot open pull requests on' : `${row.provider.kind} (${row.provider.repository})`}, pull request into ${baseBranch(row.baseRef)}`);
  if (plan.docs.branch.taken && !plan.docs.nothingToSend) note(`branch ${record.branch} on origin was pushed by somebody else; this session will use ${plan.docs.branch.next}`);
  if (changes.merge?.origin && !changes.merge.marked.length && !changes.merge.undecided.length) note(`a merge with origin/${record.branch} is open; --apply finishes it`);
  if (row.behindOrigin && row.status !== 'merged') note(`origin/${record.branch} has ${row.behindOrigin} commit(s) of somebody else; --apply merges them first`);
  if (row.pr) note(`pull request: ${row.pr.url || row.pr.id} (${row.pr.state})`);
  for (const problem of plan.problems) note(`BLOCKED: ${maskTextUrls(problem)}`);
  for (const warning of plan.warnings) note(`warning: ${maskTextUrls(warning)}`);
  const name = shellQuote(record.id);
  if (!plan.ok) note('fix what is blocked, then run this again');
  else if (plan.docs.nothingToSend) note(nothingText(changes));
  else if (row.status === 'merged') note(`the pull request is merged; remove the worktree with: gojo docs finish ${name} --cleanup`);
  else if (row.actions.some((a) => ['commit', 'merge', 'push', 'create-pr'].includes(a.type))) note(`send it with: gojo docs finish ${name} --apply`);
  else if (row.pr?.state === 'closed') note(`the pull request was closed without a merge, so nothing is sent again until a doc changes; to give these docs up: gojo worktree remove _workspace repository ${shellQuote(record.slug)} --force`);
  else note('everything is sent');
}

function commit({ record, worktree, changes }) {
  const { source } = changes;
  const step = (args, label) => { const r = git(worktree, args); if (r.status !== 0) fail(`${label}: ${maskTextUrls((r.stderr || r.stdout || r.error?.message || '').trim()).slice(-600)}`); };
  step(['add', '-A', '--', source], 'could not stage the docs');
  // --only: a file someone staged elsewhere since the check above is not part of this commit.
  step(['commit', '-q', '-m', record.title || `Docs for ${sessionRefs(record).join(', ')}`, '--only', '--', source], 'could not commit the docs');
}

/** Send the docs. Every step leaves the session so that running this again goes on from there. */
function apply(opts, ws, id) {
  settleRename(ws, readTaskRecord(ws, id));
  let origin = lookAtOrigin(ws, readTaskRecord(ws, id));
  let state = build(opts, ws, id, origin);
  const again = () => { state = build(opts, ws, id, origin); };
  const refuse = (plan, done = 'nothing was committed or sent') => fail(`${done}:\n  - ${plan.problems.map(maskTextUrls).join('\n  - ')}`);
  const copied = toCopy(state.harvest).length;
  if (state.row.status !== 'cleaned' && state.plan.ok) {
    if (applyHarvest(ws, state.record, state.harvest)) writeTaskRecord(ws, state.record);
    if (copied) {
      again(); // the copied files are judged like every other file
      if (!state.plan.ok) refuse(state.plan, `${copied} file(s) were copied from the scratch worktree into the docs folder, but nothing was committed or sent`);
    }
  }
  const { record, worktree } = state;
  if (state.row.status === 'cleaned') fail(`docs session ${id} is already finished`);
  if (!state.plan.ok) refuse(state.plan);
  if (state.plan.docs.nothingToSend) return { record, plan: state.plan, changes: state.changes, sent: false };

  const renamed = state.plan.docs.branch.taken ? { from: record.branch, to: origin.next } : null;
  if (renamed) {
    renameBranch(ws, record, origin.next);
    origin = { ...origin, state: 'absent', tip: null, foreign: false, next: null };
  }
  const concluded = Boolean(state.changes.merge);
  const chosen = state.plan.warnings.filter((warning) => warning.includes('was changed on both sides')); // gone once the merge is committed
  const committed = concluded ? 0 : state.changes.pending.length;
  if (concluded) concludeMerge(worktree, state.changes.source);
  else if (committed) commit(state);
  const merged = origin.pushed && origin.tip ? mergeOrigin(worktree, record.branch, applyCommand(record)) : 0;
  if (renamed || concluded || committed || merged) again();
  if (state.changes.pending.length) fail(`more files changed while the docs were being sent (${few(state.changes.pending)}); the others are committed, nothing was pushed; run this again`);
  if (!state.plan.ok) refuse(state.plan, 'the docs are committed, but nothing was pushed');
  let applied;
  let unsent = null; // what a failed git push printed
  const run = (tool, args, options) => {
    const r = spawnSync(tool, args, options);
    if (tool === 'git' && args.includes('push') && (r.error || r.status !== 0)) unsent = r.stderr || r.error?.message || `exit ${r.status}`;
    return r;
  };
  try { applied = applyFinishPlan(state.plan, state.record, ws, { run }); }
  catch (e) {
    if (unsent === null) throw e;
    if (/\[rejected\].*\((?:fetch first|non-fast-forward)\)/.test(unsent)) fail(`somebody pushed to ${state.record.branch} while the docs were being sent. The docs are committed; run ${applyCommand(record)} again, which takes in what they pushed`);
    // A hook, a branch rule, a found secret, no network: running this again changes none of it.
    fail(`the docs are committed, but branch ${state.record.branch} could not be pushed. Running this again does not help before the reason is settled:\n${originSaid(unsent)}`);
  }
  applied.warnings.unshift(...chosen);
  // What was in the pull request when it is merged, also when somebody adds to it until then.
  const home = homeOf(state.record);
  if (home.sentHead !== state.row.head) {
    home.sentHead = state.row.head;
    writeTaskRecord(ws, state.record);
  }
  return { record: state.record, plan: state.plan, changes: state.changes, sent: true, committed, copied, merged: merged || (concluded ? 1 : 0), renamed, applied };
}

function reportApplied(opts, { record, plan, changes, sent, committed = 0, copied = 0, merged = 0, renamed = null, applied = null }) {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(maskDeepUrls({ ...(applied || { schema: 1, applied: false, pushed: [], pullRequests: [], warnings: plan.warnings }), docs: plan.docs, committed, copied, merged, renamed }), null, 2)}\n`);
    return;
  }
  if (!sent) {
    say(`docs session ${record.id} - ${nothingText(changes)}`);
    for (const warning of plan.warnings) warn(maskTextUrls(warning));
    return;
  }
  say(`docs session ${record.id} - applied`);
  if (copied) note(`copied ${copied} file(s) from the scratch worktree`);
  if (renamed) note(`branch ${renamed.from} on origin was pushed by somebody else, so this session's branch is now ${renamed.to}`);
  if (committed) note(`committed ${committed} file(s)`);
  if (merged) note(`merged what was new in origin/${record.branch}`);
  if (applied.pushed.length) note(`pushed branch ${record.branch} of the workspace repository`);
  for (const pr of applied.pullRequests) note(`opened ${pr.provider} pull request ${pr.id}${pr.draft ? ' (draft)' : ''}: ${pr.url}`);
  const opened = new Set(applied.pullRequests.map((pr) => pr.id));
  for (const pr of applied.linkedPullRequests.filter((p) => !opened.has(p.id))) note(`updated pull request ${pr.id}: ${pr.url}`);
  for (const warning of [...plan.warnings, ...applied.warnings]) warn(maskTextUrls(warning));
  if (!committed && !merged && !applied.pushed.length && !applied.linkedPullRequests.length) note('everything was already sent');
  note(`after the merge: gojo docs finish ${shellQuote(record.id)} --cleanup`);
}

/** Remove the worktree of a session that never held any docs: there is no pull request to wait for. */
function dropEmpty(ws, { record, worktree, changes, row }) {
  for (const file of changes.starters) fs.rmSync(path.join(worktree, file));
  removeTaskWorktree(ws, worktree, { providerMerged: { head: row.head, branch: record.branch } });
  return finished(ws, record);
}

function finished(ws, record) {
  homeOf(record).cleanedAt = new Date().toISOString();
  Object.assign(record, { status: 'merged', updated: new Date().toISOString() });
  writeTaskRecord(ws, record);
  return { schema: 1, cleanup: true, removed: [WORKSPACE_REF], alreadyRemoved: [], kept: [], branchesDeleted: [WORKSPACE_REF], taskStatus: 'merged', notesKept: true };
}

/**
 * Remove the scratch worktrees of a session that is done. They go before the
 * docs worktree: when one must stay, the session stays open with it. Returns
 * what was removed and what was kept, with the reason.
 */
function removeScratch(ws, { record, domain, harvest }) {
  const done = { removed: [], kept: [] };
  for (const repo of record.docsRepos.filter((r) => r.scratchBase)) {
    const unsent = unsentDocs(harvest, repo.ref);
    if (unsent.length) {
      done.kept.push({ repo: repo.ref, reason: `its scratch worktree has docs that were not sent: ${unsent.slice(0, 5).map((f) => shown(f.source)).join(', ')}${unsent.length > 5 ? ` and ${unsent.length - 5} more` : ''}; send them with --apply, or drop them with --cleanup --exclude GLOB` });
      continue;
    }
    const [group, name] = repo.ref.split('/');
    try { softly(() => removeScratchWorktree(ws, domain, repo.ref, { dest: path.resolve(ws, repo.code), name: record.slug })); }
    catch (e) { done.kept.push({ repo: repo.ref, reason: maskTextUrls(e.message) }); continue; }
    // From here on the session reads the main clone again, should its own worktree have to stay.
    repo.code = path.relative(ws, worktreeSource(ws, domain, group, name)).split(path.sep).join('/');
    for (const key of ['scratchBase', 'scratchRef', 'harvested', 'skipped']) delete repo[key];
    Object.assign(record, { scratch: record.docsRepos.some((r) => r.scratchBase), updated: new Date().toISOString() });
    writeTaskRecord(ws, record);
    done.removed.push(repo.ref);
  }
  return done;
}

function cleanup(opts, ws, id) {
  settleRename(ws, readTaskRecord(ws, id));
  const origin = lookAtOrigin(ws, readTaskRecord(ws, id));
  const state = build(opts, ws, id, origin);
  const { record, plan, row, harvest, changes } = state;
  const empty = plan.docs.nothingToSend;
  const keep = (kept, scratch = []) => ({ record, warnings: plan.warnings, result: { schema: 1, cleanup: true, removed: [], alreadyRemoved: [], kept, branchesDeleted: [], scratchRemoved: scratch, taskStatus: record.status, notesKept: true } });
  if (harvest.problems.some((problem) => problem.startsWith('--exclude'))) fail(harvest.problems.find((problem) => problem.startsWith('--exclude')));
  if (plan.docs.interrupted) {
    if (fs.existsSync(state.worktree)) return keep([{ repo: WORKSPACE_REF, reason: row.problems[0] }]);
    if (!dropStartedBranch(ws, record)) return keep([{ repo: WORKSPACE_REF, reason: `branch ${record.branch} has commits of its own; ${row.problems[0]}` }]);
    delete record.starting;
    return { record, warnings: [], result: { ...finished(ws, record), scratchRemoved: [], removed: [] } };
  }
  // The plan is blocked then, and cleanup does not know more than the plan. An empty session has nothing to lose.
  if (origin.state === 'unknown' && !empty && row.status !== 'cleaned') {
    return { ...keep([{ repo: WORKSPACE_REF, reason: `${origin.reason}; nothing was removed` }]), warnings: plan.warnings.filter((warning) => warning !== origin.reason) };
  }
  let scratch = { removed: [], kept: [] };
  if (empty || (row.status === 'merged' && !whyKept(row, Boolean(providerAttestation(row))))) {
    // Git removes ignored files with the worktree and says nothing.
    if (changes.ignored.length) {
      return keep([{ repo: WORKSPACE_REF, reason: `${changes.ignored.length} doc(s) in it were never sent, because the workspace's .gitignore ignores them: ${few(changes.ignored)}; move or rename them and send them with --apply, or drop them with --cleanup --exclude GLOB` }]);
    }
    leaveBefore(ws, state);
    scratch = removeScratch(ws, state);
  }
  if (scratch.kept.length) return keep([...scratch.kept, { repo: WORKSPACE_REF, reason: 'a scratch worktree of this session is still there' }], scratch.removed);
  const result = empty ? dropEmpty(ws, state) : cleanupFinishedTask(plan, record, ws, state.domain);
  return { record, warnings: plan.warnings, result: { ...result, scratchRemoved: scratch.removed } };
}

/** Standing in one of the worktrees is refused before the first of them is removed. */
function leaveBefore(ws, { record, worktree }) {
  const here = realpathLoose(process.cwd());
  for (const dir of [worktree, ...record.docsRepos.filter((r) => r.scratchBase).map((r) => path.resolve(ws, r.code))]) {
    if (isWithin(realpathLoose(dir), here)) fail(`the current directory is inside this worktree, which this removes; leave it first: ${dir}`);
  }
}

function reportCleanup(opts, { record, result, warnings }) {
  if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(result), null, 2)}\n`);
  else {
    say(`docs session ${record.id} - cleanup`);
    for (const ref of result.scratchRemoved) note(`removed the scratch worktree of ${ref}`);
    for (const ref of result.removed) note(`removed its worktree${result.branchesDeleted.includes(ref) ? ' and its local branch' : ''}`);
    if (result.alreadyRemoved.length) note('already cleaned up');
    for (const item of result.kept) note(`kept ${item.repo === WORKSPACE_REF ? 'its worktree' : item.repo}: ${maskTextUrls(item.reason)}`);
    if (result.kept.length) for (const warning of warnings) warn(maskTextUrls(warning));
    note(result.taskStatus === 'merged' ? 'the session is finished; notes are kept' : 'the session stays open; notes are kept');
  }
  if (result.kept.length) process.exitCode = 1;
}

/** Plan (default), --apply or --cleanup for docs session `id`. */
export function finishDocsSession(opts, ws, id) {
  if (opts.apply && opts.cleanup) fail('choose one of --apply (send the docs) or --cleanup (remove the worktree after the merge)');
  if (opts.draft && !opts.apply) fail('--draft needs --apply');
  const first = readTaskRecord(ws, id);
  if (!opts.apply && !opts.cleanup) {
    // Only gojo's own record is put right here; --apply would do the same.
    if (cutOffRename(ws, first)) withTaskApplyLock(ws, id, () => softly(() => settleRename(ws, readTaskRecord(ws, id))));
    const state = build(opts, ws, id, lookAtOrigin(ws, readTaskRecord(ws, id)));
    if (opts.json) process.stdout.write(`${JSON.stringify(maskDeepUrls(state.plan), null, 2)}\n`);
    else printPlan(state);
    if (!state.plan.ok) process.exitCode = 1;
    return;
  }
  // softly: fail() would end the process with the apply lock's cleanup skipped.
  const finish = () => withTaskApplyLock(ws, id, () => softly(() => (opts.cleanup ? cleanup(opts, ws, id) : apply(opts, ws, id))));
  // A start that is still running holds the other lock; whoever takes both takes that one first.
  const done = opts.cleanup && first.starting ? withStartLock(ws, finish) : finish();
  refreshArtifactsMap();
  if (opts.cleanup) reportCleanup(opts, done);
  else reportApplied(opts, done);
}
