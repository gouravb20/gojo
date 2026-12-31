// One machine-local record per cross-repo task: which repositories it touches,
// the worktree of each, the merge order and the branch. The work item and the
// pull requests are the shared truth; the record only lets this machine
// resume. It lives under .gojo/state/tasks/, which is local state and never enters
// git (DOMAIN_IGNORES keeps it out of status, commit and superproject). Records
// from before 0.42.0 are read from .gojo/context/tasks/ and move on their next
// write (src/domain/local-state.mjs).
import path from 'node:path';
import { readJsonStrict, withFileLock, writeJson } from '../core/files.mjs';
import { existingTaskRecordFile, taskRecordFiles, taskRecordsDir } from '../domain/local-state.mjs';
import { untrackedFiles } from '../git-guard.mjs';
import { SHARED_FOLDERS, normalizeRepo, repositoryEntries } from '../domain/load.mjs';
import { fail, softly } from '../cli/output.mjs';

/** A work item gojo can link to: ADO-123, AB#123 (Azure Boards), owner/repo#123 or #123 (a GitHub issue). */
export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._#/\\-]{0,79}$/;

/** The safe name a task id becomes: a branch and a directory name. */
export function taskSlug(id) {
  const slug = String(id).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) fail(`'${id}' has no usable task name left for a branch or directory`);
  return slug;
}

/** Where a record is written, and what its locks are named after. */
export const taskRecordFile = (ws, idOrSlug) => path.join(taskRecordsDir(ws), `${taskSlug(idOrSlug)}.json`);

/** Read the record of one task; null when this machine has none. */
export function readTaskRecord(ws, idOrSlug) {
  const file = existingTaskRecordFile(ws, taskSlug(idOrSlug));
  if (!file) return null;
  return validateTaskRecord(readJsonStrict(file, null), file);
}

export function validateTaskRecord(record, file) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail(`${file} is not a task record; remove it or re-run gojo start`);
  if (record.schema !== 1) fail(`${file} uses schema ${record.schema}; this gojo reads schema 1 - upgrade gojo`);
  if (typeof record.id !== 'string' || typeof record.branch !== 'string' || !Array.isArray(record.repos)
    || record.repos.some((r) => !r || typeof r.ref !== 'string')) {
    fail(`${file} is not a valid task record; remove it or re-run gojo start`);
  }
  return record;
}

/** A record in the workspace's Git is never read (local-state.mjs): written there, this machine's own would be lost. */
export function assertOwnRecordFile(ws, idOrSlug) {
  const file = taskRecordFile(ws, idOrSlug);
  if (untrackedFiles(ws, [file]).length) return;
  fail(`${path.relative(ws, file)} is in the workspace's Git, so gojo cannot keep its own record of ${idOrSlug} there; use another name, or take it out of Git: git rm -r --cached .gojo/state`);
}

/** Write one record under the cross-process lock (concurrent `gojo start` runs share this directory). */
export function writeTaskRecord(ws, record) {
  const slug = record.slug || taskSlug(record.id);
  assertOwnRecordFile(ws, slug);
  withFileLock(taskRecordFile(ws, slug), () => {
    writeJson(taskRecordFile(ws, slug), record, false);
  });
}

/**
 * Hold the per-task apply lock for the whole of fn: two concurrent
 * `gojo finish --apply` runs must not both decide to create the same PR. It is
 * a different lock from the record write lock, which checkpoints take inside it.
 * Resuming a docs session takes it too: both write back the whole record.
 */
export function withTaskApplyLock(ws, idOrSlug, fn, opts) {
  return withFileLock(`${taskRecordFile(ws, idOrSlug)}.apply`, fn, opts);
}

/**
 * Locked read-modify-write of one record: re-read and validate the file, let
 * `mutator` change it in place (or return a replacement), and write only when
 * the content changed apart from `updated`. Returns the record as stored.
 */
export function updateTaskRecord(ws, idOrSlug, mutator) {
  const file = taskRecordFile(ws, idOrSlug);
  assertOwnRecordFile(ws, idOrSlug);
  return withFileLock(file, () => {
    const source = existingTaskRecordFile(ws, taskSlug(idOrSlug));
    if (!source) fail(`no gojo start task record for ${idOrSlug}`);
    const current = validateTaskRecord(readJsonStrict(source, null), source);
    const before = comparableRecord(current);
    const next = mutator(current) || current;
    validateTaskRecord(next, file);
    if (comparableRecord(next) === before) return current;
    next.updated = new Date().toISOString();
    writeJson(file, next, false);
    return next;
  });
}

const comparableRecord = (record) => {
  const { updated, ...rest } = record;
  return JSON.stringify(rest);
};

/** Every readable task record. `strict: false` skips a damaged file instead of failing the caller. */
export function listTaskRecords(ws, { strict = true } = {}) {
  const found = [];
  for (const file of taskRecordFiles(ws)) {
    try {
      // softly: fail() would end the process here, also for a caller that skips damaged files.
      found.push(softly(() => validateTaskRecord(readJsonStrict(file, null), file)));
    } catch (e) {
      if (strict) throw e;
    }
  }
  return found;
}

/** Every Git URL the domain declares: repositories, the wiki and the shared folders. */
function declaredRepositoryUrls(domain) {
  const urls = repositoryEntries(domain)
    .map((item) => normalizeRepo(item)?.repo)
    .filter((url) => typeof url === 'string' && url);
  for (const key of SHARED_FOLDERS) {
    if (typeof domain[key]?.repo === 'string' && domain[key].repo) urls.push(domain[key].repo);
  }
  return [...new Set(urls)];
}

/** `org/project` an Azure DevOps remote URL names, or null. */
export function azureProjectOf(url) {
  const ssh = /^git@(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):v3\/([^/]+)\/([^/]+)\/[^/]+/.exec(url);
  if (ssh) return { org: ssh[1], project: ssh[2] };
  const https = /dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\//.exec(url);
  if (https) return { org: https[1], project: https[2] };
  const legacy = /https:\/\/([^/.@]+)\.visualstudio\.com\/([^/]+)\/_git\//.exec(url);
  if (legacy) return { org: legacy[1], project: legacy[2] };
  return null;
}

/** `owner/repo` a GitHub remote URL names, or null. */
export function githubRepoOf(url) {
  const value = String(url || '');
  const sshUrl = /^ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(value);
  if (sshUrl) return `${sshUrl[1]}/${sshUrl[2]}`;
  const ssh = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(value);
  if (ssh) return `${ssh[1]}/${ssh[2]}`;
  const https = /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(value);
  if (https) return `${https[1]}/${https[2]}`;
  return null;
}

/**
 * The work item an id names, or null. The organisation and project come from
 * this workspace's own remotes, so the link is the one this team uses;
 * ADO-123 without an Azure DevOps remote links to nothing rather than guessing.
 */
export function workItemOf(domain, id) {
  const urls = declaredRepositoryUrls(domain);
  const ado = /^ADO-(\d+)$/i.exec(id) || /^AB#(\d+)$/i.exec(id);
  if (ado) {
    const project = urls.map(azureProjectOf).find(Boolean);
    return project ? { provider: 'azure-boards', url: `https://dev.azure.com/${project.org}/${project.project}/_workitems/edit/${ado[1]}` } : null;
  }
  const namedIssue = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)$/.exec(id);
  if (namedIssue) return { provider: 'github', url: `https://github.com/${namedIssue[1]}/${namedIssue[2]}/issues/${namedIssue[3]}` };
  const localIssue = /^#(\d+)$/.exec(id);
  if (localIssue) {
    const repo = urls.map(githubRepoOf).find(Boolean);
    return repo ? { provider: 'github', url: `https://github.com/${repo}/issues/${localIssue[1]}` } : null;
  }
  return null;
}
