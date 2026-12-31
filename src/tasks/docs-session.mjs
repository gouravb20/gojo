// A docs session (gojo docs, gojo start --docs): a task whose only repository is
// the workspace itself. Its worktree holds the docs folder of each product
// repository; the code is only read. The record's shape is described in
// docs-sessions.mjs, whose openDocsSessions() is what hooks and the gateway read.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkBelow, isWithin, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { gitRefProblem, gitText } from '../core/git.mjs';
import { withFileLock } from '../core/files.mjs';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { DOCS_KIND, WORKSPACE_REF } from '../docs-sessions.mjs';
import { repositoryDocs } from '../docs-rules.mjs';
import { loadDomain } from '../domain/load.mjs';
import { existingTaskRecordFile, taskRecordsDir } from '../domain/local-state.mjs';
import { activeProfileDir } from '../domain/profiles.mjs';
import { rawDomain } from '../domain/store.mjs';
import { GOJO_BRANCH } from '../gojo-branch.mjs';
import { hooksState } from '../hooks/infra.mjs';
import { refreshArtifactsMap } from '../mcp/artifacts.mjs';
import { shellQuote } from '../new-setup.mjs';
import { loadWorktreePolicy } from '../worktrees/policy.mjs';
import { docsWorktreePath, removeTaskWorktree, worktreeSource } from '../worktrees/paths.mjs';
import { adoptScratchWorktree, createScratchWorktree, removeScratchWorktree, restoreScratchWorktree, scratchTaken } from '../worktrees/scratch.mjs';
import { adoptDocsWorktree, createDocsWorktree, docsNameTaken, fetchTeamBranch, originBranches, restoreDocsWorktree } from '../worktrees/workspace-repository.mjs';
import { lookAtOrigin, recordedPush, settleRename } from './docs-branch.mjs';
import { listTaskRecords, readTaskRecord, taskRecordFile, taskSlug, withTaskApplyLock, workItemOf, writeTaskRecord } from './record.mjs';
import { resolveRef } from './refs.mjs';
import { cleanTitle, lookupWorkItemTitle } from './title.mjs';

const MAX_NAME = 72; // a branch and a folder name; leaves room for -and-3-more-2

/** The README.md gojo writes in a new docs folder. */
export const starterReadme = (ref) => `# ${ref}

Docs about \`${ref}\`, shared with the team through this workspace's repository.
Write them with \`gojo docs ${ref}\`; the code itself stays in its own repository.
`;

export const homeOf = (record) => record.repos.find((r) => r.ref === WORKSPACE_REF) || null;
export const isDocsSession = (record) => record?.kind === DOCS_KIND && typeof homeOf(record)?.path === 'string' && Array.isArray(record.docsRepos)
  && record.docsRepos.every((r) => ['ref', 'docs', 'code'].every((key) => typeof r?.[key] === 'string'));
export const isOpenSession = (record) => isDocsSession(record) && record.status !== 'merged' && !homeOf(record).cleanedAt;
export const sessionRefs = (record) => record.docsRepos.map((r) => r.ref);
export const sessionWorktree = (ws, record) => path.resolve(ws, homeOf(record).path);
export const openSessionRecords = (ws) => listTaskRecords(ws, { strict: false }).filter(isOpenSession);
const sameRefs = (a, b) => a.length === b.length && [...a].sort().join('\0') === [...b].sort().join('\0');

/** The domain with the context folder the session's own branch declares: the workspace may be on another branch. */
export function sessionDomain(domain, worktree) {
  const source = rawDomain(worktree)?.context?.source;
  if (!source) return domain;
  safeDomainPath(worktree, source, 'context.source');
  return { ...domain, context: { ...domain.context, source } };
}

/** docs-shop-api, or docs-shop-api-and-1-more for several repositories. */
export function sessionName(refs) {
  const more = refs.length > 1 ? `-and-${refs.length - 1}-more` : '';
  const base = `docs-${refs[0].replaceAll('/', '-')}`.replace(/\.{2,}/g, '.');
  return `${base.slice(0, MAX_NAME - more.length).replace(/[-.]+$/, '')}${more}`;
}

function freeName(ws, domain, refs, taken) {
  const base = sessionName(refs);
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    // A record that is in Git is not read, but its place is taken all the same.
    if (!existingTaskRecordFile(ws, name) && !fs.existsSync(taskRecordFile(ws, name)) && !taken(name)) return name;
  }
  return fail(`no free session name like ${base}; pass --name`);
}

/** The open session for exactly these repositories, or null. Matched by the set: two repositories can give the same name. */
function openSessionFor(ws, refs) {
  const found = openSessionRecords(ws).filter((record) => sameRefs(sessionRefs(record), refs));
  if (found.length > 1) fail(`several open docs sessions are about ${refs.join(', ')}: ${found.map((r) => r.id).join(', ')}; pass --name to choose one`);
  return found[0] || null;
}

function checkExisting(record, { id, refs, branch }) {
  if (record.kind !== DOCS_KIND) fail(`task ${id} is not a docs session; use another name`);
  if (!isOpenSession(record)) fail(`docs session ${id} is already finished; use another name`);
  if (refs.length && !sameRefs(sessionRefs(record), refs)) fail(`docs session ${id} is about ${sessionRefs(record).join(', ')}; use another name for other repositories`);
  if (branch && branch !== record.branch) fail(`docs session ${id} is on branch ${record.branch}; leave --branch out to resume it`);
  return record;
}

/** Where the code of a repository is read: its main clone, which must be here. */
function codeFolder(ws, domain, ref) {
  const [group, repo] = ref.split('/');
  const dir = worktreeSource(ws, domain, group, repo);
  if (!fs.existsSync(path.join(dir, '.git'))) fail(`${ref} is not cloned here; run gojo sync first`);
  return dir;
}

const relativeTo = (ws, dir) => path.relative(ws, dir).split(path.sep).join('/');

/** A docs folder that does not exist yet (or is empty) starts with a README.md. */
function ensureDocsFolder(worktree, docs, ref) {
  const dir = assertNoSymlinkBelow(worktree, path.join(worktree, docs), `docs folder of ${ref}`);
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) fail(`${dir} is a file; the docs about ${ref} need a folder there`);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) return;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), starterReadme(ref));
}

/** Give one repository of the session a scratch worktree, or put its deleted one back. The caller writes the record. */
function openScratch(ws, domain, policy, record, repo) {
  const where = { name: record.slug, taskId: record.id };
  if (repo.scratchBase) {
    const dest = path.resolve(ws, repo.code);
    if (fs.existsSync(dest)) return false;
    if (restoreScratchWorktree(ws, domain, repo.ref, { ...where, dest, base: repo.scratchBase, baseRef: repo.scratchRef || '' })) return false;
  }
  const made = adoptScratchWorktree(ws, domain, policy, repo.ref, where) || createScratchWorktree(ws, domain, policy, repo.ref, where);
  Object.assign(repo, { code: relativeTo(ws, made.dest), scratchBase: made.commit, scratchRef: made.baseRef });
  return true;
}

function create(ws, domain, { id: wanted, refs, branch: wantedBranch, title, scratch }) {
  if (!refs.length) fail('which repositories are the docs about? name them as group/repo (gojo repo list shows what is declared)');
  for (const ref of refs) codeFolder(ws, domain, ref);
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  const team = fetchTeamBranch(ws, domain);
  const onOrigin = originBranches(ws, wantedBranch || taskSlug(wanted || sessionName(refs)));
  if (onOrigin.problem) fail(`could not ask origin which branches the workspace repository has: ${onOrigin.problem}`);
  const nameTaken = (name, branch = name) => docsNameTaken(ws, domain, name, branch, onOrigin.names)
    || (scratch && refs.map((ref) => scratchTaken(ws, domain, policy, ref, name)).find(Boolean)) || null;
  const id = wanted || freeName(ws, domain, refs, nameTaken);
  const slug = taskSlug(id);
  const branch = wantedBranch || slug;
  const problem = gitRefProblem(branch) || (branch === GOJO_BRANCH || branch.startsWith(`${GOJO_BRANCH}/`) ? "is reserved for gojo's local docs branch" : null);
  if (problem) fail(`branch '${branch}' ${problem}`);
  const taken = wanted && nameTaken(slug, branch);
  if (taken) fail(`${taken}; use another name`);

  const now = new Date().toISOString();
  const workItem = workItemOf(domain, id);
  // Recorded before anything is made: a start that is killed half-way is found, and completed, by the next one.
  const record = {
    schema: 1, kind: DOCS_KIND, id, slug, branch,
    title: title || lookupWorkItemTitle(workItem) || `Docs for ${refs.join(', ')}`.slice(0, 200), workItem,
    status: 'active', starting: true, scratch,
    repos: [{ ref: WORKSPACE_REF, path: path.relative(ws, docsWorktreePath(ws, domain, slug)), base: team, baseRef: `origin/${team}`, baseCommit: gitText(ws, ['rev-parse', '--verify', `refs/remotes/origin/${team}`]) }],
    docsRepos: refs.map((ref) => ({ ref, docs: repositoryDocs(domain, ref), code: relativeTo(ws, codeFolder(ws, domain, ref)) })),
    mergeOrder: [WORKSPACE_REF], created: now, updated: now,
  };
  writeTaskRecord(ws, record);
  let made = null;
  try {
    made = createDocsWorktree(ws, domain, policy, { name: slug, branch, team, taskId: id });
    if (scratch) for (const repo of record.docsRepos) openScratch(ws, domain, policy, record, repo);
    return completeStart(ws, domain, record, made);
  } catch (e) {
    for (const repo of record.docsRepos.filter((r) => r.scratchBase)) {
      try { softly(() => removeScratchWorktree(ws, domain, repo.ref, { dest: path.resolve(ws, repo.code), name: slug })); }
      catch (rollback) { warn(`could not roll back ${repo.code}: ${rollback.message}`); }
    }
    try { if (made) removeTaskWorktree(ws, made.destination, { providerMerged: { head: made.commit, branch } }); }
    catch (rollback) { warn(`could not roll back ${made.destination}: ${rollback.message}`); }
    fs.rmSync(taskRecordFile(ws, slug), { force: true });
    throw e;
  }
}

/** The last step of a start: what only the new worktree can tell, and the record says the session is ready. */
function completeStart(ws, domain, record, made = null) {
  if (made) Object.assign(homeOf(record), { base: made.base, baseRef: made.baseRef, baseCommit: made.baseCommit });
  const own = sessionDomain(domain, sessionWorktree(ws, record));
  for (const repo of record.docsRepos) repo.docs = repositoryDocs(own, repo.ref);
  delete record.starting;
  record.updated = new Date().toISOString();
  writeTaskRecord(ws, record);
  return record;
}

/** One lock for the lookup, the name and the record of a start: two runs cannot start the same session. */
export const withStartLock = (ws, fn) => withFileLock(path.join(taskRecordsDir(ws), 'docs-start'), fn, { timeoutMs: 300000 });

/** Resume: the worktree is there, or is put back from the session's branch, or is started again when the branch is gone too. */
function resume(ws, domain, record) {
  const home = homeOf(record);
  const worktree = sessionWorktree(ws, record);
  for (const { ref } of record.docsRepos) codeFolder(ws, domain, ref);
  if (fs.existsSync(worktree)) {
    const top = gitText(worktree, ['rev-parse', '--show-toplevel']);
    if (!top || realpathLoose(top) !== realpathLoose(worktree)) fail(`${worktree} is not a Git worktree; move it away and run this again`);
    settleRename(ws, record);
    const there = gitText(worktree, ['branch', '--show-current']);
    if (there !== record.branch) fail(`${worktree} is on branch ${there || '(detached)'}, not ${record.branch}; switch it back first`);
    adoptDocsWorktree(ws, { dest: worktree, name: record.slug, branch: record.branch, id: record.id, home });
    return record.starting ? completeStart(ws, domain, record) : record;
  }
  if (path.resolve(worktree) !== docsWorktreePath(ws, domain, record.slug)) fail(`the worktree of docs session ${record.id} is missing: ${worktree}`);
  if (!restoreDocsWorktree(ws, domain, record)) {
    const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
    const team = fetchTeamBranch(ws, domain);
    const origin = recordedPush(home) ? lookAtOrigin(ws, record) : null;
    if (origin?.state === 'unknown') fail(origin.reason);
    if (origin?.foreign) warn(`branch ${record.branch} on origin is somebody else's now, so this session starts again from ${team}; what it sent before is in its own pull request`);
    const pushed = Boolean(origin?.tip && origin.pushed);
    return completeStart(ws, domain, record, createDocsWorktree(ws, domain, policy, { name: record.slug, branch: record.branch, team, taskId: record.id, pushed }));
  }
  return record.starting ? completeStart(ws, domain, record) : record;
}

function resumeScratch(ws, domain, record) {
  const policy = loadWorktreePolicy(ws, activeProfileDir(ws));
  for (const repo of record.docsRepos) {
    if (!openScratch(ws, domain, policy, record, repo)) continue;
    // Written after each one: a failure at the next repository must not forget this one.
    Object.assign(record, { scratch: true, updated: new Date().toISOString() });
    writeTaskRecord(ws, record);
  }
}

/**
 * Resume under the lock gojo docs finish holds, from the record as it is then:
 * whichever runs second sees what the first one wrote. Null when the session
 * was finished in the meantime.
 */
const reopen = (ws, domain, id, scratch) => withTaskApplyLock(ws, id, () => {
  const record = readTaskRecord(ws, id);
  if (!isOpenSession(record)) return null;
  resume(ws, domain, record);
  if (scratch || record.scratch) resumeScratch(ws, domain, record);
  return record;
}, { timeoutMs: 300000 });

/**
 * Start or resume a docs session. Without `id` the open session for the same
 * repositories is resumed and a new one is named after them. One lock covers
 * the lookup, the name and the record, so two runs cannot start the same one.
 * `scratch` also gives an open session that has none its scratch worktrees.
 */
export function openDocsSession(ws, { id = null, refs: names = [], branch = null, title = '', scratch = false }) {
  const domain = loadDomain(ws);
  const refs = [...new Set(names.map((name) => resolveRef(domain, name)))];
  const result = withStartLock(ws, () => softly(() => {
    const known = id ? readTaskRecord(ws, id) : openSessionFor(ws, refs);
    if (id && known) checkExisting(known, { id, refs, branch });
    const resumed = known && reopen(ws, domain, known.id, scratch);
    if (id && known && !resumed) checkExisting(readTaskRecord(ws, id), { id, refs, branch }); // finished while this waited
    const record = resumed || create(ws, domain, { id, refs, branch, title: cleanTitle(title), scratch });
    const worktree = sessionWorktree(ws, record);
    for (const { ref, docs } of record.docsRepos) ensureDocsFolder(worktree, docs, ref);
    return { record, resumed: Boolean(resumed) };
  }));
  refreshArtifactsMap();
  return result;
}

// ── opening Claude ──────────────────────────────────────────────────────────

const launchLine = ({ cwd, docsDir, dirs }) => [
  `cd ${shellQuote(cwd)} &&`, ...(docsDir ? [`GOJO_DOCS_DIR=${shellQuote(docsDir)}`] : []), 'claude',
  ...dirs.flatMap((dir) => ['--add-dir', shellQuote(dir)]),
].join(' ');

/**
 * How Claude opens for a session: { cwd, docsDir, dirs, line, single }. It starts
 * in the first repository's code with every docs folder, and the code of the
 * other repositories, attached. GOJO_DOCS_DIR is set only when there is one
 * docs folder it can mean; `single` has one line per repository for skills
 * that work on one project at a time.
 */
export function sessionLaunch(ws, record) {
  const worktree = sessionWorktree(ws, record);
  const rows = record.docsRepos.map((r) => ({ ref: r.ref, docs: path.join(worktree, r.docs), code: path.resolve(ws, r.code) }));
  const open = { cwd: rows[0].code, docsDir: rows.length === 1 ? rows[0].docs : null, dirs: [...rows.map((r) => r.docs), ...rows.slice(1).map((r) => r.code)] };
  return { ...open, line: launchLine(open), single: rows.length > 1 ? rows.map((r) => ({ ref: r.ref, line: launchLine({ cwd: r.code, docsDir: r.docs, dirs: [r.docs] }) })) : [] };
}

export function printSession(ws, { record, resumed }, { launch = sessionLaunch(ws, record) } = {}) {
  const worktree = sessionWorktree(ws, record);
  say(`docs session ${record.id} - ${resumed ? 'resumed' : 'started'}${record.branch === record.id ? '' : `, branch ${record.branch}`}`);
  for (const r of record.docsRepos) note(`${r.ref}: write in ${path.join(worktree, r.docs)}; ${r.scratchBase ? `build and run in ${path.resolve(ws, r.code)}, a throwaway copy that is never pushed` : `the code in ${path.resolve(ws, r.code)} is read-only`}`);
  if (record.workItem?.url) note(`work item: ${record.workItem.url}`);
  note(`open Claude with:\n  ${launch.line}`);
  for (const one of launch.single) note(`only ${one.ref}:\n  ${one.line}`);
  note(`when the docs are ready: gojo docs finish ${shellQuote(record.id)}`);
  if (!hooksState('user', ws)) warn('user-scope gojo hooks are not installed; sessions in the code folder carry no guard or context (gojo hooks install --scope user)');
}

// ── which session a command means ───────────────────────────────────────────

const list = (records) => records.map((r) => `${r.id} (${sessionRefs(r).join(', ')})`).join('; ');

/** The session a name or repository names; without one, the session of the current directory or the only open one. */
export function chooseSession(ws, wanted, { cwd = process.cwd(), docsDir = process.env.GOJO_DOCS_DIR || '' } = {}) {
  const open = openSessionRecords(ws);
  if (wanted) {
    let refs = [];
    try { const domain = loadDomain(ws); refs = softly(() => wanted.split(',').filter(Boolean).map((name) => resolveRef(domain, name.trim()))); } catch { /* not repositories: a session name */ }
    // A name wins over a short repository name; a full group/repo is a repository first.
    const byName = () => { const record = readTaskRecord(ws, wanted); return isDocsSession(record) ? record : null; };
    if (!refs.length || !wanted.includes('/')) { const record = byName(); if (record) return record; }
    if (refs.length) {
      const exact = open.filter((r) => sameRefs(sessionRefs(r), refs));
      const found = exact.length ? exact : open.filter((r) => refs.every((ref) => sessionRefs(r).includes(ref)));
      if (found.length === 1) return found[0];
      if (found.length) fail(`several open docs sessions are about ${refs.join(', ')}: ${list(found)}; name one`);
      return byName() || fail(`no open docs session is about ${refs.join(', ')}; gojo docs list shows the open ones`);
    }
    return fail(`no docs session is named ${wanted}; gojo docs list shows the open ones`);
  }
  if (!open.length) fail('no docs session is open; start one with gojo docs <group/repo>');
  const here = realpathLoose(cwd);
  const within = (dir) => isWithin(realpathLoose(dir), here);
  const inDocs = open.filter((r) => within(sessionWorktree(ws, r)));
  if (inDocs.length === 1) return inDocs[0];
  const inCode = open.filter((r) => r.docsRepos.some((d) => within(path.resolve(ws, d.code))));
  if (inCode.length === 1) return inCode[0];
  const named = docsDir ? inCode.filter((r) => r.docsRepos.some((d) => realpathLoose(path.join(sessionWorktree(ws, r), d.docs)) === realpathLoose(docsDir))) : [];
  if (named.length === 1) return named[0];
  if (open.length === 1) return open[0];
  return fail(`several docs sessions are open: ${list(inCode.length ? inCode : open)}; name one`);
}

