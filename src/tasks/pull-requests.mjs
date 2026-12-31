// Provider and pull-request body helpers for gojo finish --apply.
//
// Every host call is explicit argv built here (no jq, no dynamic Azure
// extension install) and every error is URL-masked. This module never pushes,
// merges, force-pushes or touches a worktree: it creates PRs, reads and
// rewrites their bodies, and marks automatic drafts ready.
//
// PR bodies carry three gojo-managed sections delimited by exact HTML comment
// markers. On a reused PR only those regions are replaced; everything a human
// wrote outside them is preserved byte for byte. Damaged, duplicated or
// mismatched markers stop the edit instead of rewriting the description.
import { maskTextUrls } from '../core/git.mjs';
import { fail } from '../cli/output.mjs';

const SECTIONS = ['changes', 'tests', 'siblings'];
const LEGACY_SIBLING_LINE = 'Sibling pull requests are listed below once they are open.';
const MAX_COMMITS = 20;
const MAX_STAT_LINES = 200;
const MAX_STAT_BYTES = 12 * 1024;

const clean = (value) => maskTextUrls(String(value || '').trim()).slice(-600);
const baseName = (ref) => String(ref || '').replace(/^refs\/remotes\/origin\//, '').replace(/^origin\//, '').replace(/^refs\/heads\//, '') || null;
// Commit subjects, diff stats and test commands are repository content: they
// must not be able to forge a gojo marker or inject HTML into the PR body.
const escapeText = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function runTool(run, tool, args, cwd) {
  const env = { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no' };
  const result = run(tool, args, { cwd, env, encoding: 'utf8', timeout: 120000 });
  if (result.error) fail(`${tool} ${args.slice(0, 2).join(' ')} failed: ${clean(result.error.message)}`);
  if (result.status !== 0) fail(`${tool} ${args.slice(0, 2).join(' ')} failed: ${clean(result.stderr || result.stdout || `exit ${result.status}`)}`);
  return String(result.stdout || '');
}

function parseJson(text, label) {
  try { return JSON.parse(text); } catch { fail(`${label} returned unreadable JSON`); }
}

/** `owner/repo#123` or the ADO work-item number a task id/work item names. */
function azureWorkItemId(plan) {
  const fromId = /^(?:ADO-|AB#)(\d+)$/i.exec(String(plan.task.id || ''));
  if (fromId) return fromId[1];
  return /_workitems\/edit\/(\d+)/.exec(String(plan.task.workItem?.url || ''))?.[1] || null;
}

/** Native work-item/issue references: AB#123 for ADO, owner/repo#123 for GitHub. */
function workItemLines(plan) {
  const item = plan.task.workItem;
  if (!item?.url) return [];
  if (item.provider === 'azure-boards') {
    const id = azureWorkItemId(plan);
    if (id) return [`Work item: AB#${id}`];
  }
  const issue = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(item.url);
  if (issue) return [`Related: ${issue[1]}/${issue[2]}#${issue[3]}`];
  return [`Work item: ${item.url}`];
}

const MAX_DOC_FILES = 40;
const DOC_CHANGE = { A: 'new', D: 'removed' };
/** A file name as one line of inline code: no backtick or control character can end it. */
const fileName = (name) => `\`${escapeText(String(name).replace(/[`\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?'))}\``;

/** The changed docs per repository; `docs` is [{ ref, folder, files: [{ status, path }] }], with ref null for other context files. */
function docsBlock(docs) {
  const lines = ['<!-- gojo:begin changes -->', '## Changed docs'];
  let left = MAX_DOC_FILES;
  for (const group of docs) {
    if (!group.files.length) continue;
    lines.push('', group.ref ? `**${escapeText(group.ref)}** (in ${fileName(group.folder)})` : '**Other context files**');
    for (const file of group.files.slice(0, left)) lines.push(`- ${fileName(file.path)}${DOC_CHANGE[file.status] ? ` (${DOC_CHANGE[file.status]})` : ''}`);
    if (group.files.length > left) lines.push(`- … ${group.files.length - left} more file(s)`);
    left = Math.max(0, left - group.files.length);
  }
  lines.push('<!-- gojo:end changes -->');
  return lines.join('\n');
}

function changesBlock(changes) {
  if (changes?.docs) return docsBlock(changes.docs);
  const lines = ['<!-- gojo:begin changes -->', '## Changes'];
  const commits = Array.isArray(changes?.commits) ? changes.commits.slice(0, MAX_COMMITS) : [];
  const omitted = Number(changes?.omittedCommits || 0) + Math.max(0, (changes?.commits?.length || 0) - commits.length);
  if (omitted > 0) lines.push(`- … ${omitted} earlier commit(s) omitted`);
  for (const commit of commits) lines.push(`- \`${escapeText(commit.sha)}\` ${escapeText(commit.subject)}`);
  if (!commits.length && !omitted) lines.push('No commits are ahead of the recorded base.');
  let truncated = Boolean(changes?.truncated);
  let stat = escapeText(String(changes?.diffStat || '').trimEnd());
  let statLines = stat ? stat.split('\n') : [];
  if (statLines.length > MAX_STAT_LINES) { statLines = statLines.slice(0, MAX_STAT_LINES); truncated = true; }
  stat = statLines.join('\n');
  if (stat.length > MAX_STAT_BYTES) { stat = stat.slice(0, MAX_STAT_BYTES); truncated = true; }
  lines.push('', '```');
  if (stat) lines.push(stat);
  if (truncated) lines.push('… diff stat truncated');
  lines.push('```', '<!-- gojo:end changes -->');
  return lines.join('\n');
}

function testsBlock(testResult) {
  const lines = ['<!-- gojo:begin tests -->', '## Tests'];
  if (testResult?.status === 'passed' && testResult.command) {
    lines.push(`Passed during \`gojo finish --apply\` before any push in this run: \`${escapeText(testResult.command)}\``);
  } else lines.push('Not run: no test command is declared for this repository in `domain.json`.');
  lines.push('<!-- gojo:end tests -->');
  return lines.join('\n');
}

function siblingsBlock(siblings) {
  const lines = ['<!-- gojo:begin siblings -->', '## Sibling pull requests'];
  for (const sibling of siblings || []) {
    if (sibling?.url && sibling?.ref) lines.push(`- ${sibling.ref}: ${sibling.url}`);
  }
  lines.push('<!-- gojo:end siblings -->');
  return lines.join('\n');
}

const blocksFor = (changes, tests, siblings) => ({
  changes: changesBlock(changes), tests: testsBlock(tests), siblings: siblingsBlock(siblings),
});

/** A docs pull request has no tests and no siblings to report. */
const sectionsFor = (changes) => (changes?.docs ? ['changes'] : SECTIONS);

/** The body a newly created PR starts with; sibling URLs are filled in by the sync that follows. */
export function renderInitialPrBody({ plan, row, siblings = [] }) {
  const docs = row.changeSummary?.docs;
  const lines = [docs ? `Docs session: ${plan.task.id}` : `Task: ${plan.task.id} (${plan.task.branch})`];
  if (plan.task.title) lines.push('', plan.task.title);
  const workItem = workItemLines(plan);
  if (workItem.length) lines.push('', ...workItem);
  if (docs) lines.push('', `Shared documentation about ${docs.filter((d) => d.ref).map((d) => d.ref).join(', ')}. No product repository changes.`);
  const position = plan.mergeOrder.indexOf(row.ref) + 1;
  if (!docs) lines.push('', `Merge order: ${plan.mergeOrder.join(' -> ')}`, `Position: ${position || '?'} of ${plan.mergeOrder.length}`);
  const blocks = blocksFor(row.changeSummary, row.testResult, siblings);
  return `${lines.join('\n')}\n\n${sectionsFor(row.changeSummary).map((name) => blocks[name]).join('\n\n')}\n`;
}

const MARKER_RE = /<!--[ \t]*gojo:(begin|end)[ \t]+([A-Za-z-]+)[ \t]*-->/g;

/** Locate well-formed managed regions, or report why the body must not be edited. */
function managedRegions(body) {
  const tokens = [];
  MARKER_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RE.exec(body))) tokens.push({ kind: match[1], name: match[2], index: match.index, end: match.index + match[0].length });
  const regions = [];
  const open = [];
  for (const token of tokens) {
    if (!SECTIONS.includes(token.name)) return { damaged: `unknown gojo section '${token.name}'` };
    if (token.kind === 'begin') {
      if (open.length) return { damaged: `gojo section '${token.name}' starts inside '${open.at(-1).name}'` };
      if (regions.some((region) => region.name === token.name)) return { damaged: `duplicate gojo section '${token.name}'` };
      open.push(token);
    } else {
      const begin = open.pop();
      if (!begin || begin.name !== token.name) return { damaged: `gojo end marker for '${token.name}' has no matching begin` };
      regions.push({ name: token.name, start: begin.index, end: token.end });
    }
  }
  if (open.length) return { damaged: `gojo section '${open.at(-1).name}' is never closed` };
  return { regions };
}

/**
 * Replace the managed sections of an existing body. Human text outside the
 * markers survives untouched; a body without markers keeps its text and gains
 * all three sections. Returns the body, whether it changed, and a warning when
 * the markers were too damaged to edit safely.
 */
export function mergeManagedPrSections(body, { changes, tests, siblings } = {}) {
  const original = String(body ?? '');
  const blocks = blocksFor(changes, tests, siblings);
  const { regions, damaged } = managedRegions(original);
  if (damaged) return { body: original, changed: false, warning: `PR description was not edited: ${damaged}` };
  let next = original;
  for (const region of [...(regions || [])].sort((a, b) => b.start - a.start)) {
    next = next.slice(0, region.start) + blocks[region.name] + next.slice(region.end);
  }
  // Only the exact placeholder line an older gojo wrote is dropped, wherever it
  // sits; the managed sibling section replaces it. Generated blocks never
  // contain that line, and every other byte outside the markers is kept.
  if (next.split('\n').some((line) => line.replace(/\r$/, '') === LEGACY_SIBLING_LINE)) {
    next = next.split('\n').filter((line) => line.replace(/\r$/, '') !== LEGACY_SIBLING_LINE).join('\n');
  }
  const present = new Set((regions || []).map((region) => region.name));
  const missing = sectionsFor(changes).filter((name) => !present.has(name));
  if (missing.length) {
    const separator = next === '' || next.endsWith('\n\n') ? '' : next.endsWith('\n') ? '\n' : '\n\n';
    next = `${next}${separator}${missing.map((name) => blocks[name]).join('\n\n')}\n`;
  }
  return { body: next, changed: next !== original, warning: null };
}

function target(row, pr) {
  const kind = pr?.provider || row.provider.kind;
  return {
    kind,
    id: pr?.id ?? pr?.number ?? pr?.pullRequestId ?? null,
    url: pr?.url || null,
    org: row.provider.org,
    project: row.provider.project,
    repository: row.provider.repository,
  };
}

const azureOrgOnlyArgs = (t) => ['--org', `https://dev.azure.com/${t.org}`];
const azureOrgArgs = (t) => [...azureOrgOnlyArgs(t), '--project', t.project];

/** Open one PR for a row. Reviewers and the draft flag apply to new PRs only. */
export function createPr({ run, plan, row, body, draft = false }) {
  const base = baseName(row.baseRef);
  if (!base) fail(`${row.ref}: the task record has no base branch, so no PR can be opened`);
  const title = plan.task.title || plan.task.id;
  const reviewers = Array.isArray(row.reviewers) ? row.reviewers : [];
  // The planner normalizes reviewers; refuse anything a provider CLI could read as an option.
  for (const reviewer of reviewers) {
    if (typeof reviewer !== 'string' || !reviewer.trim() || reviewer.startsWith('-') || /[\0\r\n]/.test(reviewer)) {
      fail(`${row.ref}: refusing unusable reviewer ${JSON.stringify(reviewer)}`);
    }
  }
  const now = new Date().toISOString();
  if (row.provider.kind === 'github') {
    const repo = row.provider.repository;
    const args = ['pr', 'create', '--repo', repo, '--head', row.branch, '--base', base, '--title', title, '--body', body];
    if (draft) args.push('--draft');
    for (const reviewer of reviewers) args.push('--reviewer', reviewer);
    const output = runTool(run, 'gh', args, row.path);
    const url = output.trim().split('\n').filter(Boolean).at(-1) || '';
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) fail(`gh pr create for ${row.ref} did not return a pull request URL`);
    const id = Number(url.split('/').pop());
    const [owner, name] = repo.split('/');
    return {
      provider: 'github', id, url, ref: row.ref, path: row.path, org: null, project: null,
      pr: { number: id, url, state: 'OPEN', headRefName: row.branch, baseRefName: base, headRefOid: row.head,
        isDraft: Boolean(draft), createdAt: now, headRepository: { name }, headRepositoryOwner: { login: owner } },
    };
  }
  if (row.provider.kind !== 'azure-devops') fail(`${row.ref}: this Git host has no supported PR tool; open the PR manually`);
  const args = ['repos', 'pr', 'create', '--repository', row.provider.repository,
    '--source-branch', `refs/heads/${row.branch}`, '--target-branch', `refs/heads/${base}`,
    ...azureOrgArgs(row.provider), '--title', title, '--description', body, '-o', 'json'];
  if (draft) args.push('--draft', 'true');
  if (reviewers.length) args.push('--reviewers', ...reviewers);
  const workItem = plan.task.workItem?.provider === 'azure-boards' ? azureWorkItemId(plan) : null;
  if (workItem) args.push('--work-items', workItem);
  const parsed = parseJson(runTool(run, 'az', args, row.path), `az repos pr create for ${row.ref}`);
  const id = parsed?.pullRequestId;
  // az returns the REST URL (…/_apis/git/repositories/…); people and the
  // planner use the web link, so always build that from org/project/repo/id.
  const url = `https://dev.azure.com/${row.provider.org}/${row.provider.project}/_git/${row.provider.repository}/pullrequest/${id}`;
  if (!Number.isInteger(id) || !url) fail(`az repos pr create for ${row.ref} did not return a pull request id`);
  return {
    provider: 'azure-devops', id, url, ref: row.ref, path: row.path, org: row.provider.org, project: row.provider.project,
    pr: { pullRequestId: id, url, status: 'active', sourceRefName: `refs/heads/${row.branch}`,
      targetRefName: `refs/heads/${base}`, lastMergeSourceCommit: { commitId: row.head },
      isDraft: Boolean(draft), creationDate: now },
  };
}

/** Current description of an existing PR, so human edits outside gojo's markers survive. */
export function readPrBody({ run, row, pr }) {
  const t = target(row, pr);
  if (t.kind === 'github') {
    const parsed = parseJson(runTool(run, 'gh', ['pr', 'view', t.url, '--json', 'body'], row.path), `gh pr view for ${row.ref}`);
    return String(parsed?.body || '');
  }
  const parsed = parseJson(runTool(run, 'az', ['repos', 'pr', 'show', '--id', String(t.id), ...azureOrgOnlyArgs(t), '-o', 'json'], row.path),
    `az repos pr show for ${row.ref}`);
  return String(parsed?.description || '');
}

export function updatePrBody({ run, row, pr, body }) {
  const t = target(row, pr);
  if (t.kind === 'github') {
    runTool(run, 'gh', ['pr', 'edit', t.url, '--body', body], row.path);
    return;
  }
  runTool(run, 'az', ['repos', 'pr', 'update', '--id', String(t.id), '--description', body, ...azureOrgOnlyArgs(t), '-o', 'json'], row.path);
}

/** Mark an automatic multi-repo draft ready. Requested or unknown drafts are never readied. */
export function readyPr({ run, row, pr }) {
  const t = target(row, pr);
  if (t.kind === 'github') {
    runTool(run, 'gh', ['pr', 'ready', t.url], row.path);
    return;
  }
  runTool(run, 'az', ['repos', 'pr', 'update', '--id', String(t.id), '--draft', 'false', ...azureOrgOnlyArgs(t), '-o', 'json'], row.path);
}
