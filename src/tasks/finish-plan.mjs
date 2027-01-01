// Read-only preflight for finishing a gojo start task. This module never
// writes the task record or Git index, pushes, creates a PR, installs a CLI
// extension or removes a worktree. A later apply phase must re-plan first.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { workspaceDir } from '../core/workspace.mjs';
import { declaredRepositories, loadDomain, normalizeRepo, slashTrim } from '../domain/load.mjs';
import { gitOriginUrl, gitRefProblem, gitText, maskTextUrls } from '../core/git.mjs';
import { shellQuote } from '../agent.mjs';
import { codeTaskProblem } from '../gojo-branch.mjs';
import { DOCS_KIND, WORKSPACE_REF } from '../docs-sessions.mjs';
import { worktreeIdentity } from '../worktrees/identity.mjs';
import { azureProjectOf, githubRepoOf, readTaskRecord } from './record.mjs';
import { fail } from '../cli/output.mjs';

const cleanText = (value) => maskTextUrls(String(value || '').trim()).slice(-500);
const count = (cwd, args) => {
  const text = gitText(cwd, args);
  return text !== null && /^\d+$/.test(text) ? Number(text) : null;
};
const MAX_SUMMARY_COMMITS = 20;
const sameSet = (a, b) => a.length === b.length && new Set(a).size === a.length && [...a].sort().join('\0') === [...b].sort().join('\0');
export const baseBranch = (ref) => String(ref || '').replace(/^refs\/remotes\/origin\//, '').replace(/^origin\//, '').replace(/^refs\/heads\//, '') || null;

function declarationMap(domain) {
  const root = slashTrim(domain.repositories.root || 'repos');
  const found = new Map();
  for (const raw of declaredRepositories(domain)) {
    const item = normalizeRepo(raw);
    const relative = slashTrim(item.path);
    if (relative.startsWith(`${root}/`)) found.set(relative.slice(root.length + 1), item);
  }
  return found;
}

function azureRepositoryOf(url) {
  const match = /\/_git\/([^/?#]+?)(?:\.git)?(?:[/?#]|$)/.exec(String(url || ''))
    || /^git@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):v3\/[^/]+\/[^/]+\/([^/]+?)(?:\.git)?$/.exec(String(url || ''));
  return match?.[1] || null;
}

function providerOf(url, fallbackRef) {
  const github = githubRepoOf(url);
  if (github) return { kind: 'github', tool: 'gh', repository: github };
  const azure = azureProjectOf(url);
  if (azure) return { kind: 'azure-devops', tool: 'az', repository: azureRepositoryOf(url) || fallbackRef.split('/')[1], ...azure };
  return { kind: 'other', tool: null, repository: null };
}

function normalizePr(provider, raw) {
  const id = raw.number ?? raw.id ?? raw.pullRequestId ?? null;
  const rawState = String(raw.state || raw.status || 'unknown').toLowerCase();
  const state = ({ active: 'open', completed: 'merged', abandoned: 'closed' })[rawState] || rawState;
  let url = raw.url || raw.html_url || null;
  if (provider.kind === 'azure-devops' && id !== null) url = `https://dev.azure.com/${provider.org}/${provider.project}/_git/${provider.repository}/pullrequest/${id}`;
  const owner = raw.headRepositoryOwner?.login || raw.headRepositoryOwner?.name || null;
  const name = raw.headRepository?.name || null;
  return {
    id, url, state, provider: provider.kind,
    headRefName: raw.headRefName || raw.sourceRefName || null,
    baseRefName: raw.baseRefName || raw.targetRefName || null,
    headRefOid: raw.headRefOid || raw.lastMergeSourceCommit?.commitId || null,
    headRepository: owner && name ? `${owner}/${name}` : null,
    body: typeof raw.body === 'string' ? raw.body : (typeof raw.description === 'string' ? raw.description : null),
    draft: typeof raw.isDraft === 'boolean' ? raw.isDraft : (typeof raw.draft === 'boolean' ? raw.draft : null),
    createdAt: raw.createdAt || raw.created_at || raw.creationDate || null,
    mergedAt: raw.mergedAt || raw.merged_at || (state === 'merged' ? raw.closedDate || raw.closed_at || null : null),
  };
}

function pullRequests(provider, branch, cwd, saved, run) {
  if (provider.kind === 'other') return { tool: { name: null, available: false }, status: 'unsupported', pullRequests: [], warning: null };
  // az may otherwise install its DevOps extension dynamically, even here.
  const env = { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' };
  const version = run(provider.tool, ['--version'], { cwd, env, encoding: 'utf8', timeout: 5000 });
  const available = !version.error && version.status === 0;
  const tool = { name: provider.tool, available };
  // Installed, but too slow to say so: that is an unknown state, not a missing tool.
  if (version.error?.code === 'ETIMEDOUT') return { tool, status: 'unknown', pullRequests: saved ? [saved] : [], warning: `${provider.tool} did not answer within 5 s` };
  if (!available) return { tool, status: 'unavailable', pullRequests: saved ? [saved] : [], warning: `${provider.tool} is not available` };
  const args = provider.kind === 'github'
    ? ['pr', 'list', '--repo', provider.repository, '--head', branch, '--state', 'all', '--json', 'number,url,state,headRefName,baseRefName,headRefOid,headRepository,headRepositoryOwner,body,isDraft,createdAt,mergedAt']
    : ['repos', 'pr', 'list', '--repository', provider.repository, '--source-branch', `refs/heads/${branch}`,
      '--org', `https://dev.azure.com/${provider.org}`, '--project', provider.project, '--status', 'all', '-o', 'json'];
  const result = run(provider.tool, args, { cwd, env, encoding: 'utf8', timeout: 15000 });
  if (result.error || result.status !== 0) {
    return { tool, status: 'unknown', pullRequests: saved ? [saved] : [], warning: cleanText(result.stderr || result.error?.message || 'pull request query failed') };
  }
  if (!String(result.stdout || '').trim()) return { tool, status: 'unknown', pullRequests: saved ? [saved] : [], warning: `${provider.tool} returned an empty PR response` };
  try {
    const rows = JSON.parse(result.stdout);
    if (!Array.isArray(rows)) throw new Error('expected a JSON array');
    const pullRequests = rows.map((row) => normalizePr(provider, row));
    if (pullRequests.some((pr) => pr.id === null || !['open', 'merged', 'closed'].includes(pr.state))) {
      return { tool, status: 'unknown', pullRequests: saved ? [saved] : [], warning: `${provider.tool} returned an unusable PR response` };
    }
    return { tool, status: rows.length ? 'found' : 'none', pullRequests, warning: null };
  } catch (e) {
    return { tool, status: 'unknown', pullRequests: saved ? [saved] : [], warning: `could not parse ${provider.tool} PR response: ${cleanText(e.message)}` };
  }
}

/**
 * What the Git host says about pull requests from the recorded branch, for a
 * docs session: { saved, pullRequests }, or { problem } when it could not be asked.
 */
export function branchPullRequests(ws, record, ref, { run = spawnSync } = {}) {
  const provider = providerOf(gitOriginUrl(ws), ref);
  const saved = normalizePr(provider, record.repos.find((item) => item.ref === ref).pr);
  const { status, pullRequests: found, warning } = pullRequests(provider, record.branch, ws, saved, run);
  return ['found', 'none'].includes(status) ? { saved, pullRequests: found, problem: null } : { saved, pullRequests: [], problem: warning || 'this Git host cannot be asked' };
}

/** Resolve a record path without confining it to the workspace: external roots are supported. */
function recordedPath(ws, saved, id) {
  if (typeof saved.path !== 'string' || !saved.path || path.isAbsolute(saved.path) || saved.path.includes('\0')) fail(`task ${id}: invalid recorded worktree path`);
  return path.resolve(ws, saved.path);
}

/** Whether the directory at a recorded path is the worktree this task made. A docs session's worktree is known by the session's name. */
function ownsWorktree(identity, record, ref) {
  if (record.kind === DOCS_KIND && ref === WORKSPACE_REF) return identity?.kind === 'docs' && identity.task === record.slug;
  return identity?.kind === 'worktree' && `${identity.group}/${identity.repo}` === ref && identity.taskId === record.id;
}

/** What Git could not say blocks the plan, and cleanup names it instead of a conclusion drawn without it. */
function unreadable(row, problem) {
  row.problems.push(problem);
  row.unreadable ??= problem;
}

function inspectRepository(ws, domain, record, ref, docs) {
  const saved = record.repos.find((item) => item.ref === ref);
  if (!saved) fail(`task ${record.id}: merge order names ${ref}, but the record has no such repository`);
  const destination = recordedPath(ws, saved, record.id);
  const cleaned = typeof saved.cleanedAt === 'string' && saved.cleanedAt;
  const row = {
    ref, path: destination, branch: record.branch, baseRef: saved.baseRef || null, baseCommit: saved.baseCommit || null,
    exists: fs.existsSync(destination), trusted: false, head: null, currentBranch: null, dirty: null, upstream: null,
    originBranch: `origin/${record.branch}`, originBranchExists: false, aheadBase: null, aheadOrigin: null,
    unpushed: null, behindOrigin: null, behindUpstream: null,
    provider: null, tool: { name: null, available: false }, prStatus: 'unknown', pullRequests: [],
    checks: [{ name: 'tests', status: 'not-run', detail: 'gojo finish is a read-only planner' }],
    test: null, reviewers: [], commits: [], diffStat: '', changeSummary: { commits: [], omittedCommits: 0, diffStat: '', truncated: false },
    testResult: saved.finish?.test || null, pr: null, recordedPr: saved.pr || null,
    actions: [], problems: [], warnings: [], status: 'missing', ...(docs ? { docs: true } : {}),
  };
  if (cleaned && !fs.existsSync(destination)) {
    row.exists = false;
    row.status = 'cleaned';
    row.warnings.push(`worktree was removed by gojo finish --cleanup at ${cleaned}`);
    return row;
  }
  if (!row.exists || !fs.existsSync(path.join(destination, '.git'))) {
    row.exists = false;
    row.problems.push(`worktree is missing: ${destination}`);
    return row;
  }
  const identity = worktreeIdentity(ws, domain, destination);
  if (!ownsWorktree(identity, record, ref)) {
    if (identity) row.problems.push('the directory at the recorded path is not this task’s recorded worktree');
    else unreadable(row, 'could not tell whether the directory at the recorded path is this task’s recorded worktree');
    row.status = 'blocked';
    return row;
  }
  row.trusted = true;
  row.head = gitText(destination, ['rev-parse', '--verify', 'HEAD']);
  row.currentBranch = gitText(destination, ['branch', '--show-current']);
  if (row.head === null) unreadable(row, 'could not read HEAD, so what was merged or sent is unknown');
  if (row.currentBranch === null) unreadable(row, 'could not read the current branch');
  else if (row.currentBranch !== record.branch) row.problems.push(`expected branch ${record.branch}, found ${row.currentBranch || '(detached HEAD)'}`);
  // Override status.showUntrackedFiles and avoid Git's optional index refresh:
  // the planner must see untracked work and must not write the index.
  const dirty = gitText(destination, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all', '--no-renames']);
  if (dirty === null) unreadable(row, 'could not read Git status');
  else row.dirty = Boolean(dirty);
  // gojo docs finish --apply commits what a docs session wrote; for every other task that is the user's step.
  if (docs) row.toCommit = docs.pending;
  else if (row.dirty) row.problems.push('uncommitted changes');
  const local = codeTaskProblem(destination, row.head);
  if (local) row.problems.push(local);
  row.upstream = gitText(destination, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  if (!gitText(destination, ['remote', 'get-url', 'origin'])) unreadable(row, 'no origin remote, or Git could not read it');
  if (saved.baseCommit) {
    row.aheadBase = count(destination, ['rev-list', '--count', `${saved.baseCommit}..HEAD`]);
    if (row.aheadBase === null) row.warnings.push(`base commit ${saved.baseCommit} is unavailable in this clone`);
  } else {
    // An adopted worktree may have no recorded base: fall back to the recorded
    // base branch on origin, and refuse to guess if that is unavailable too.
    const base = baseBranch(saved.baseRef);
    row.aheadBase = base ? count(destination, ['rev-list', '--count', `refs/remotes/origin/${base}..HEAD`]) : null;
    if (row.aheadBase === null) row.problems.push('the task record has no usable base commit or base branch; cannot tell whether there is work to ship');
    else row.warnings.push(`the task record has no base commit; counted against origin/${base}`);
  }
  // A docs session's branch may not be on origin although one of that name is: then it is somebody else's.
  const originTip = docs && !docs.pushed ? null : gitText(destination, ['rev-parse', '--verify', `refs/remotes/origin/${record.branch}`]);
  row.originBranchExists = Boolean(originTip);
  if (originTip) {
    const pair = gitText(destination, ['rev-list', '--left-right', '--count', `origin/${record.branch}...HEAD`]);
    const match = /^(\d+)\s+(\d+)$/.exec(pair || '');
    if (match) {
      row.behindOrigin = Number(match[1]);
      row.behindUpstream = row.behindOrigin;
      row.aheadOrigin = Number(match[2]);
      row.unpushed = row.aheadOrigin;
    } else row.problems.push(`could not compare HEAD with origin/${record.branch}`);
  } else {
    // A backup/fork branch is not the publish target. Only the task's base (or
    // origin as a fallback) proves which commits still need origin/<branch>.
    row.unpushed = row.aheadBase ?? count(destination, ['rev-list', '--count', 'HEAD', '--not', '--remotes/origin']);
    row.aheadOrigin = row.unpushed;
    row.behindOrigin = 0;
    row.behindUpstream = 0;
  }
  if (row.unpushed === null) row.problems.push('could not count commits missing from the origin task branch');
  const comparison = saved.baseCommit && /^[0-9a-f]{40,64}$/.test(saved.baseCommit)
    ? saved.baseCommit
    : (baseBranch(saved.baseRef) ? `refs/remotes/origin/${baseBranch(saved.baseRef)}` : null);
  if (comparison && row.aheadBase) {
    const log = gitText(destination, ['log', '--reverse', '--format=%H%x09%s', `${comparison}..HEAD`, '--']);
    row.commits = (log || '').split('\n').filter(Boolean).map((line) => {
      const tab = line.indexOf('\t');
      return { commit: tab < 0 ? line : line.slice(0, tab), subject: tab < 0 ? '' : line.slice(tab + 1) };
    });
    row.diffStat = gitText(destination, ['diff', '--stat', '--no-renames', `${comparison}..HEAD`, '--']) || '';
  }
  const shown = row.commits.slice(-MAX_SUMMARY_COMMITS);
  row.changeSummary = {
    commits: shown.map((commit) => ({ sha: commit.commit.slice(0, 12), subject: commit.subject })),
    omittedCommits: row.commits.length - shown.length, diffStat: row.diffStat, truncated: false, ...(docs ? { docs: docs.summary } : {}),
  };
  return row;
}

function matchingPrs(row) {
  const base = baseBranch(row.baseRef);
  return row.pullRequests.filter((pr) => {
    if (!pr.headRefName || baseBranch(pr.headRefName) !== row.branch) return false;
    if (base && baseBranch(pr.baseRefName) !== base) return false;
    if (row.provider.kind === 'github' && pr.headRepository?.toLowerCase() !== row.provider.repository.toLowerCase()) return false;
    return true;
  }).sort((a, b) => {
    const time = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    if (time) return time;
    return Number(b.id || 0) - Number(a.id || 0);
  });
}

/**
 * Whether the merged pull request of a docs session holds HEAD although its last
 * commit is another one: a teammate added commits before the merge. Asked only
 * when HEAD is what this session sent last, before the merge. A push after the
 * merge is in no pull request, and leaves HEAD as the tip of the branch on origin.
 * `lostDocs` then looks for proof: a teammate may also have rewritten the branch,
 * and nothing but this clone may hold the docs that were dropped.
 */
function mergeCovers(row, saved, pr, { sentHead, lostDocs }) {
  if (pr.state !== 'merged' || !pr.headRefOid || !sentHead || sentHead !== row.head || pr.headRefOid === row.head) return false;
  if (row.originBranchExists && row.aheadOrigin === 0 && row.behindOrigin === 0) return false;
  const [pushed, merged] = [Date.parse(saved.finish?.pushedAt), Date.parse(pr.mergedAt)];
  if (!(merged >= pushed)) return false;
  const lost = lostDocs(pr);
  if (lost) row.warnings.push(lost);
  return !lost;
}

function planActions(row) {
  if (!row.trusted) return;
  // Docs that --apply commits first count as unpushed work.
  const unpushed = row.unpushed || row.toCommit;
  if (row.toCommit) row.actions.push({ type: 'commit', detail: `commit ${row.toCommit} changed file(s)` });
  else if (row.dirty) row.actions.push({ type: 'commit', detail: 'review and commit the worktree changes' });
  if (row.behindOrigin && row.docs) {
    row.actions.push({ type: 'merge', detail: `merge ${row.behindOrigin} commit(s) from origin/${row.branch}` });
    if (unpushed) row.actions.push({ type: 'push', command: `git -C ${shellQuote(row.path)} push -u origin ${shellQuote(row.branch)}` });
  } else if (row.behindOrigin) {
    row.problems.push(`origin/${row.branch} is ${row.behindOrigin} commit(s) ahead; reconcile before pushing`);
    row.actions.push({ type: 'reconcile', detail: `review/fast-forward origin/${row.branch}; local and remote histories must not diverge` });
  } else if (unpushed) row.actions.push({ type: 'push', command: `git -C ${shellQuote(row.path)} push -u origin ${shellQuote(row.branch)}` });
  const candidates = matchingPrs(row);
  if (row.pullRequests.length && !candidates.length) {
    row.warnings.push('PRs returned for this branch did not match the recorded base and head repository');
    if (row.prStatus === 'found') row.prStatus = 'none';
  }
  const openCandidates = candidates.filter((pr) => pr.state === 'open');
  const selected = candidates[0] || null;
  row.pr = selected;
  row.selectedPr = selected;
  // Head-bound proof for cleanup: the newest PR merged exactly this HEAD.
  // A squash merge whose source branch was deleted still qualifies, even
  // though row.unpushed (kept truthful) then counts those commits.
  row.mergedPr = !row.toCommit && selected?.state === 'merged' && selected.headRefOid && row.head && selected.headRefOid === row.head
    ? { provider: row.provider.kind, id: selected.id, url: selected.url, head: row.head }
    : null;
  if (row.mergedPr) row.actions = row.actions.filter((action) => !['push', 'merge'].includes(action.type));
  const open = selected?.state === 'open' ? selected : null;
  const merged = selected?.state === 'merged' ? selected : null;
  const closed = selected?.state === 'closed' ? selected : null;
  // Somebody decided against these docs: nothing is sent again until there is something new.
  if (row.docs && closed?.headRefOid && closed.headRefOid === row.head && !row.toCommit) row.actions = row.actions.filter((action) => action.type !== 'push');
  const changed = (pr) => Boolean(pr && row.toCommit) || Boolean(pr?.headRefOid && row.head && pr.headRefOid !== row.head);
  const hasWork = Boolean(row.aheadBase || unpushed || changed(open) || changed(merged) || changed(closed));
  const newestTerminal = candidates.find((pr) => pr.state !== 'open');
  const currentOpens = openCandidates.filter((pr) => !newestTerminal || candidates.indexOf(pr) < candidates.indexOf(newestTerminal));
  if (hasWork && open && currentOpens.length > 1) {
    row.problems.push(`multiple open PRs match this branch (${currentOpens.map((pr) => pr.id).join(', ')}); close or merge the duplicates before finishing`);
  }
  // Any open PR older than the newest terminal one is ambiguous, whatever head
  // the terminal PR merged: creating another PR would duplicate the open one.
  let ambiguous = hasWork && open && currentOpens.length > 1;
  if (hasWork && selected && selected.state !== 'open' && openCandidates.length) {
    ambiguous = true;
    row.problems.push(`newest PR ${selected.id} is ${selected.state}, but older open PR ${openCandidates[0].id} also matches; reconcile them before finishing`);
  }
  if (hasWork && !baseBranch(row.baseRef)) row.problems.push('the task record has no usable base branch; restore baseRef before finishing');
  if (open) {
    row.actions.push({ type: unpushed ? 'update-pr' : 'review-pr', url: open.url, detail: unpushed ? 'push to update the existing PR' : 'no new commits to publish' });
    if (!unpushed && changed(open) && !(row.docs && row.behindOrigin)) row.problems.push('the open PR tip differs from local HEAD; reconcile before finishing');
  } else if (merged && !changed(merged) && (merged.headRefOid || !row.aheadBase)) {
    row.status = 'merged';
    if (!row.problems.length) row.actions.push({ type: 'cleanup', url: merged.url, detail: 'the PR is merged; remove this worktree with gojo finish --cleanup' });
  } else if (closed && !changed(closed)) {
    row.actions.push({ type: 'review-pr', url: closed.url, detail: 'the existing PR is closed; review it before creating another' });
  } else if (hasWork && (!row.behindOrigin || row.docs)) {
    if (row.provider.kind === 'other') row.actions.push({ type: 'manual-pr', detail: 'open the PR with this Git host' });
    else if (['none', 'found'].includes(row.prStatus) && row.tool.available) row.actions.push({ type: 'create-pr', provider: row.provider.kind });
  }
  if (ambiguous) row.actions = row.actions.filter((action) => !['push', 'create-pr'].includes(action.type));
  if (row.prStatus === 'unknown' && hasWork) row.problems.push(`could not determine existing PRs: ${row.warnings.at(-1) || 'query failed'}`);
  if (row.prStatus === 'unavailable' && hasWork) row.problems.push(`${row.tool.name} is required to inspect and create PRs`);
  if (!row.problems.length) row.status = row.status === 'merged' ? 'merged' : (row.actions.length ? 'ready' : 'nothing-to-ship');
  else row.status = row.dirty ? 'dirty' : 'blocked';
}

/**
 * Build the complete dry-run document. Throws only for an invalid task/request.
 * `docs` describes a docs session's files (finish-docs-session.mjs): how many
 * --apply would commit, the summary its pull request shows, whether the branch
 * on origin is the one it `pushed`, which pull requests of that name are its own
 * (`ownsPr`), the commit it sent last (`sentHead`), and what a merged pull
 * request that ends at another commit is missing of it (`lostDocs`).
 */
export function buildFinishPlan(opts, { run = spawnSync, docs = null } = {}) {
  const ws = opts.workspacePath || workspaceDir();
  const id = opts.positionals?.[0];
  if (!id) fail('usage: gojo finish <task> [--json]');
  const record = readTaskRecord(ws, id);
  if (!record) fail(`no gojo start task record for ${id}; gojo status --json lists tasks.active (legacy gojo task IDs are not supported here)`);
  const branchProblem = gitRefProblem(record.branch);
  if (branchProblem) fail(`task ${id}: recorded branch ${record.branch} ${branchProblem}`);
  if (!Array.isArray(record.repos) || !record.repos.length) fail(`task ${id}: the record lists no repositories`);
  const refs = record.repos.map((item) => item.ref);
  if (new Set(refs).size !== refs.length) fail(`task ${id}: the record contains duplicate repositories`);
  const mergeOrder = record.mergeOrder?.length ? record.mergeOrder : refs;
  if (!sameSet(mergeOrder, refs)) fail(`task ${id}: merge order must contain every recorded repository exactly once`);
  const domain = loadDomain(ws);
  const declarations = declarationMap(domain);
  const plan = {
    schema: 1, dryRun: true, ok: true,
    task: { id: record.id, title: record.title || null, status: record.status, branch: record.branch, workItem: record.workItem || null },
    workspace: ws, mergeOrder, testsRun: false, draft: Boolean(opts.draft), repositories: [], actions: [], problems: [], warnings: [],
  };
  for (const ref of mergeOrder) {
    const saved = record.repos.find((item) => item.ref === ref);
    const row = inspectRepository(ws, domain, record, ref, docs);
    const declaration = declarations.get(ref);
    row.test = typeof declaration?.test === 'string' && declaration.test.trim() ? declaration.test.trim() : null;
    row.testPath = row.test ? slashTrim(declaration.path) : null;
    row.testTimeoutSeconds = row.test && Number.isInteger(declaration?.testTimeoutSeconds) ? declaration.testTimeoutSeconds : null;
    row.testCommand = row.test;
    // load.mjs already rejected unusable reviewer handles and removed duplicates.
    const reviewers = docs ? domain.context.reviewers : declaration?.reviewers;
    row.reviewers = Array.isArray(reviewers) ? [...reviewers] : [];
    row.checks = [{
      name: 'tests', status: row.status === 'cleaned' ? 'skipped-cleaned' : 'not-run', command: row.test,
      detail: row.test ? 'declared; runs with --apply before any push' : 'no test command declared in domain.json',
    }];
    if (!row.test && !docs && row.status !== 'cleaned') row.warnings.push('tests not run; no test command is declared in domain.json');
    const remote = declarations.get(ref)?.repo || (row.trusted ? gitOriginUrl(row.path) : null);
    row.provider = providerOf(remote, ref);
    if (docs && row.trusted && !remote) unreadable(row, 'could not read the address of origin, so its pull requests are unknown');
    if (row.trusted) {
      const savedPr = saved.pr ? normalizePr(row.provider, saved.pr) : null;
      const result = pullRequests(row.provider, record.branch, row.path, savedPr, run);
      // The name of a docs branch may have been used before, or again, by somebody else: their pull requests are not this session's.
      if (docs) {
        result.pullRequests = result.pullRequests.filter((pr) => pr.id === savedPr?.id || docs.ownsPr(pr));
        if (result.status === 'found' && !result.pullRequests.length) result.status = 'none';
      }
      for (const pr of result.pullRequests) {
        if (savedPr && pr.id === savedPr.id) {
          if (docs && mergeCovers(row, saved, pr, docs)) pr.headRefOid = row.head;
          if (pr.body === null) pr.body = savedPr.body || (typeof saved.prBody === 'string' ? saved.prBody : null);
          if (pr.draft === null) pr.draft = savedPr.draft;
          if (!pr.createdAt) pr.createdAt = savedPr.createdAt;
        }
      }
      Object.assign(row, { tool: result.tool, prStatus: result.status, pullRequests: result.pullRequests });
      if (result.warning) row.warnings.push(result.warning);
      planActions(row);
    }
    plan.repositories.push(row);
    plan.actions.push(...row.actions.map((action) => ({ repo: ref, ...action })));
    plan.problems.push(...row.problems.map((problem) => `${ref}: ${problem}`));
    plan.warnings.push(...row.warnings.map((warning) => `${ref}: ${warning}`));
  }
  plan.ok = plan.problems.length === 0;
  return plan;
}

const ACTION_TEXT = {
  commit: (a) => a.detail,
  reconcile: (a) => a.detail,
  push: (a) => a.command,
  'create-pr': (a) => `create a ${a.provider} PR after pushing`,
  'update-pr': (a) => `update ${a.url} after pushing`,
  'review-pr': (a) => `${a.detail}${a.url ? ` (${a.url})` : ''}`,
  'manual-pr': (a) => a.detail,
  cleanup: (a) => `${a.detail}${a.url ? ` (${a.url})` : ''}`,
};

/** Human output; JSON consumers receive the document above instead. */
export function finishPlanLines(plan) {
  const lines = [`task ${plan.task.id} - dry run; nothing will be pushed, created or removed`, `branch: ${plan.task.branch}`, `merge order: ${plan.mergeOrder.join(' -> ')}`];
  if (plan.task.workItem?.url) lines.push(`work item: ${plan.task.workItem.url}`);
  for (const row of plan.repositories) {
    const commits = `ahead ${row.aheadBase ?? '?'}, unpushed ${row.unpushed ?? '?'}`;
    lines.push(`${row.ref}: ${row.status}; ${row.exists ? `${commits}; PR ${row.prStatus}` : (row.status === 'cleaned' ? 'worktree already cleaned up' : 'worktree missing')}`);
    for (const action of row.actions) lines.push(`  next: ${ACTION_TEXT[action.type]?.(action) || action.type}`);
    for (const problem of row.problems) lines.push(`  BLOCKED: ${problem}`);
    for (const warning of row.warnings) lines.push(`  warning: ${warning}`);
  }
  lines.push('tests: not run (gojo finish is a read-only planner; --apply runs every declared test before publishing)');
  if (!plan.actions.length) lines.push('no push, PR or cleanup actions are needed');
  lines.push(plan.ok ? 'plan ready; no push or PR was made' : 'plan is blocked; fix the named repositories and re-run gojo finish');
  return lines.map(maskTextUrls);
}
