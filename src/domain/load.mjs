// Loading a workspace's domain: structural and semantic validation, the local
// overlay, profile defaults, and the normalized repository list.
import fs from 'node:fs';
import path from 'node:path';
import { DOMAIN_FILE, DOMAIN_LOCAL_FILE, DOMAIN_LOCK_FILE, DOMAIN_LOCK_SCHEMA_FILE, domainFile, rawDomain, readDomainLocal } from './store.mjs';
import { isWithin, safeDomainPath } from '../core/paths.mjs';
import { fail, warn } from '../cli/output.mjs';
import { assertGitSource, gitRefProblem } from '../core/git.mjs';
import { activeProfileDir, deepMerge, gitProfilePath, profileDeclaration } from './profiles.mjs';
import { artifactsPath, organizationNameProblem } from './organization.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { domainSchemaProblems } from './schema.mjs';
import { bundleSourceProblems } from '../mcpb-sources.mjs';
import { toolsProblems } from '../core/tools.mjs';
// Used only at call time (validateDomainLocal), so the import cycle through
// client-state -> selection -> load is harmless.
import { CLIENT_IDS, ROUTE_NAME_RE } from '../mcp/client-state.mjs';

// Paths a declared repository/context/root may never occupy: gojo's own state
// and the domain contract files.
export const RESERVED_TOP_LEVEL = ['.git', '.gojo', '.claude', '.claude-home', '.agent-workspace', '.mcp.json', '.gitignore',
  '.gitmodules', DOMAIN_FILE, DOMAIN_LOCAL_FILE, DOMAIN_LOCK_FILE, 'domain.schema.json', DOMAIN_LOCK_SCHEMA_FILE];

export function reservedDestinationProblem(ws, resolved, worktreeRoot) {
  const root = path.resolve(ws);
  if (resolved === root) return 'is the workspace root';
  const first = path.relative(root, resolved).split(path.sep)[0].toLowerCase();
  if (RESERVED_TOP_LEVEL.some((r) => r.toLowerCase() === first)) return `is inside gojo's reserved '${first}'`;
  if (worktreeRoot && isWithin(path.resolve(worktreeRoot), resolved)) return 'is inside worktrees.root';
  return null;
}

export let warnedExperimentalBlock = false;

/** Trimmed, unique reviewer handles; they become arguments of gh and az. */
function reviewerList(values, label) {
  const reviewers = values.map((value) => String(value).trim());
  if (reviewers.some((value) => !value || value.startsWith('-') || /[\0\r\n]/.test(value))) {
    fail(`${label}: reviewers must be non-empty handles without NUL/newline or a leading dash`);
  }
  return [...new Set(reviewers)];
}

/** Semantic checks schema validation cannot express. */
export function validateDomainSemantics(ws, raw, local, domain) {
  if (raw.experimental !== undefined && !warnedExperimentalBlock) {
    warnedExperimentalBlock = true;
    warn(`${domainFile(ws)}: the "experimental" block is deprecated and ignored (gojo has no feature switches; gojo --help lists experimental commands under Experimental); remove it`);
  }
  if (raw.worktrees?.root !== undefined && path.isAbsolute(String(raw.worktrees.root))) {
    fail(`${domainFile(ws)}: worktrees.root must be relative to the workspace; put a machine path in ${DOMAIN_LOCAL_FILE}`);
  }
  if (local.worktrees?.root !== undefined && typeof local.worktrees.root !== 'string') fail(`${DOMAIN_LOCAL_FILE}: worktrees.root must be a string`);
  const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', path.isAbsolute(String(local.worktrees?.root || '')));
  if (!path.isAbsolute(String(domain.worktrees.root))) {
    const problem = reservedDestinationProblem(ws, worktreeRoot, null);
    if (problem) fail(`worktrees.root ${problem}`);
  }
  for (const [label, value] of [['repositories.root', domain.repositories.root], ['context.source', domain.context.source]]) {
    const problem = reservedDestinationProblem(ws, safeDomainPath(ws, value, label), worktreeRoot);
    if (problem) fail(`${label} ${problem}`);
  }
  const seen = new Set();
  for (const item of repositoryEntries(domain)) {
    const repo = normalizeRepo(item);
    const dest = safeDomainPath(ws, repo.path, `repository path ${repo.path}`);
    const problem = reservedDestinationProblem(ws, dest, worktreeRoot);
    if (problem) fail(`repository path ${repo.path} ${problem}`);
    if (seen.has(dest)) fail(`repository path ${repo.path} is declared twice`);
    seen.add(dest);
    if (repo.repo !== undefined) assertGitSource(repo.repo, `repository ${repo.path}`);
    if (repo.ref !== undefined) { const p = gitRefProblem(repo.ref); if (p) fail(`repository ${repo.path}: ref ${p}`); }
    if (repo.test !== undefined && (!String(repo.test).trim() || String(repo.test).includes('\0'))) {
      fail(`repository ${repo.path}: test must be a non-empty command without NUL bytes`);
    }
    if (repo.testTimeoutSeconds !== undefined && !(Number.isInteger(repo.testTimeoutSeconds) && repo.testTimeoutSeconds >= 1 && repo.testTimeoutSeconds <= 86400)) {
      fail(`repository ${repo.path}: testTimeoutSeconds must be a whole number of seconds from 1 to 86400`);
    }
    if (repo.reviewers !== undefined) {
      repo.reviewers = reviewerList(repo.reviewers, `repository ${repo.path}`);
    }
  }
  // Artifacts and the tasks repository are submodules of the workspace
  // itself: they may not share or nest with the wiki, a declared repository,
  // the agent context folder or each other.
  const sharedDests = [];
  for (const key of SHARED_FOLDERS) {
    const entry = domain[key];
    const dest = key === 'artifacts' ? artifactsPath(ws, domain) : safeDomainPath(ws, entry.path, `${key}.path`);
    const problem = reservedDestinationProblem(ws, dest, worktreeRoot);
    if (problem) fail(`${key}.path ${problem}`);
    for (const other of [...seen, safeDomainPath(ws, domain.context.source, 'context.source'), ...sharedDests]) {
      if (isWithin(other, dest) || isWithin(dest, other)) {
        fail(`${key}.path ${entry.path} overlaps the wiki, a declared repository, context.source or another shared folder`);
      }
    }
    sharedDests.push(dest);
    if (entry.repo !== undefined) assertGitSource(entry.repo, key);
    if (entry.folder !== undefined) {
      const p = organizationNameProblem(entry.folder, { reserved: [] });
      if (p) fail(`artifacts.folder ${p}`);
    }
    if (entry.maxFileMiB !== undefined && !(Number.isInteger(entry.maxFileMiB) && entry.maxFileMiB >= 1 && entry.maxFileMiB <= 1024)) {
      fail('artifacts.maxFileMiB must be a whole number from 1 to 1024');
    }
    if (entry.ref !== undefined) { const p = gitRefProblem(entry.ref); if (p) fail(`${key}: ref ${p}`); }
  }
  if (domain.context.reviewers !== undefined) domain.context.reviewers = reviewerList(domain.context.reviewers, 'context');
  const declaration = profileDeclaration(ws);
  if (declaration && !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source)) {
    assertGitSource(declaration.source, `profile ${declaration.name}`);
    if (declaration.ref !== undefined) { const p = gitRefProblem(declaration.ref); if (p) fail(`profile ${declaration.name}: ref ${p}`); }
    gitProfilePath(declaration);
  }
  for (const src of raw.mcp?.bundleSources || []) {
    if (src && typeof src.repository === 'string') assertGitSource(src.repository, 'mcp.bundleSources');
  }
  for (const item of domain.skills || []) {
    if (item.source === 'apm' && String(item.package).startsWith('-')) fail(`APM package '${item.package}' must not start with '-'`);
  }
  const toolProblems = toolsProblems(raw.tools);
  if (toolProblems.length) fail(`${domainFile(ws)}: ${toolProblems.join('; ')}`);
}

export function validateDomainLocal(local) {
  if (!local || typeof local !== 'object' || Array.isArray(local)) fail(`${DOMAIN_LOCAL_FILE} must contain a JSON object`);
  // mcp.servers is the per-machine connector selection; arrays replace whole
  // (deepMerge), so a local subset becomes the effective selection everywhere.
  // mcp.clients is the per-client denylist (src/mcp/client-state.mjs).
  const allowed = { worktrees: ['root'], runtime: ['target'], mcp: ['enabled', 'gateway', 'servers', 'clients'] };
  for (const [key, value] of Object.entries(local)) {
    if (!allowed[key]) fail(`${DOMAIN_LOCAL_FILE}: '${key}' is shared state; put it in domain.json`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${DOMAIN_LOCAL_FILE}: '${key}' must be an object`);
    for (const nested of Object.keys(value)) {
      if (!allowed[key].includes(nested)) fail(`${DOMAIN_LOCAL_FILE}: '${key}.${nested}' is not an allowed machine override`);
    }
  }
  if (local.mcp && Object.hasOwn(local.mcp, 'clients')) validateMcpClients(local.mcp.clients);
}

/** domain.local.json mcp.clients: { <client id>: { disabled: [<route name>...] } } and nothing else. */
function validateMcpClients(clients) {
  const where = `${DOMAIN_LOCAL_FILE}: 'mcp.clients`;
  if (!clients || typeof clients !== 'object' || Array.isArray(clients)) fail(`${where}' must be an object`);
  for (const [id, entry] of Object.entries(clients)) {
    if (!CLIENT_IDS.includes(id)) fail(`${where}.${id}' is not a client (one of ${CLIENT_IDS.join(', ')})`);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`${where}.${id}' must be an object`);
    for (const k of Object.keys(entry)) if (k !== 'disabled') fail(`${where}.${id}.${k}' is not allowed (only 'disabled')`);
    const list = entry.disabled;
    if (list === undefined) continue;
    if (!Array.isArray(list)) fail(`${where}.${id}.disabled' must be an array of route names`);
    for (const name of list) {
      if (typeof name !== 'string' || !ROUTE_NAME_RE.test(name)) fail(`${where}.${id}.disabled' holds an invalid route name: ${JSON.stringify(name)}`);
    }
  }
}

export function loadDomain(ws = workspaceDir(), required = true) {
  const raw = rawDomain(ws);
  if (!raw) {
    if (required) fail(`no domain.json in ${ws}; run 'gojo init' in that directory, 'gojo clone <workspace-repository>', or add one from domain.example.json`);
    return null;
  }
  if (raw.schemaVersion !== 1) fail(`${domainFile(ws)}: schemaVersion must be 1`);
  const structural = domainSchemaProblems(raw);
  if (structural.length) fail(`${domainFile(ws)} does not match domain.schema.json:\n  - ${structural.join('\n  - ')}`);
  const declaration = profileDeclaration(ws);
  if (!declaration || !/^[A-Za-z0-9._-]+$/.test(declaration.name || '')) fail(`${domainFile(ws)}: profile must be a simple name or a named source object`);
  if (declaration.source === 'workspace') safeDomainPath(ws, declaration.path || '.gojo/profile', 'profile.path');
  if (!['auto', 'bundled', 'home', 'workspace'].includes(declaration.source) && typeof declaration.source !== 'string') {
    fail(`${domainFile(ws)}: invalid profile source`);
  }
  if (!['auto', 'bundled', 'home', 'workspace'].includes(declaration.source) && !declaration.source.trim()) {
    fail(`${domainFile(ws)}: Git profile source must be non-empty`);
  }
  for (const problem of bundleSourceProblems(raw.mcp?.bundleSources, 'domain.json mcp.bundleSources')) fail(`${domainFile(ws)}: ${problem}`);
  const profileDir = activeProfileDir(ws);
  if (!fs.existsSync(path.join(profileDir, 'gojo.json'))) fail(`unknown gojo profile '${raw.profile}' (${profileDir} is missing)`);
  const local = readDomainLocal(ws);
  validateDomainLocal(local);
  const domain = deepMerge({
    repositories: { root: 'repos', items: [], submodules: true },
    context: { source: 'docs' },
    skills: [
      { source: 'local', path: '.gojo/skills', target: 'skills' },
      { source: 'local', path: '.gojo/hooks', target: 'hooks' },
    ],
    mcp: { enabled: false, servers: [] },
    worktrees: { root: '.worktrees', layout: '{group}/{repo}/{task}' },
    runtime: { target: 'host' },
  }, deepMerge(raw, local));
  normalizeWikiAndArtifacts(ws, domain);
  // Validate every path before any command can write through it.
  validateDomainSemantics(ws, raw, local, domain);
  for (const item of domain.skills || []) {
    if (!['local', 'apm'].includes(item.source)) fail(`unsupported skill source '${item.source}'`);
    if (item.source === 'local') {
      safeDomainPath(ws, item.path, `skills path ${item.path}`);
      if (!['skills', 'hooks', 'claude'].includes(item.target || 'skills')) fail(`unsupported local asset target '${item.target}'`);
    } else if (typeof item.package !== 'string' || !item.package.trim()) {
      fail('APM skill entries require a non-empty package');
    }
  }
  const worktreeRoot = safeDomainPath(ws, domain.worktrees.root, 'worktrees.root', true);
  if (worktreeRoot === path.resolve(ws)) fail('worktrees.root must not be the workspace root');
  for (const item of repositoryEntries(domain)) {
    safeDomainPath(ws, typeof item === 'string' ? item : item.path, 'repository path');
  }
  return domain;
}

/**
 * The wiki is the workspace's human-first Markdown documentation: a folder
 * tracked by the workspace repository, or its own repository (wiki.repo)
 * cloned and locked like any declared repository. Artifacts (HTML and
 * Markdown outputs) are a Git submodule of the workspace (artifacts.repo).
 */
export function normalizeWikiAndArtifacts(ws, domain) {
  const listed = domain.repositories.wiki || [];
  if (listed.length > 1) fail(`${domainFile(ws)}: declare one wiki, as the top-level "wiki" object`);
  if (listed.length && domain.wiki) fail(`${domainFile(ws)}: the wiki is declared twice; keep only the top-level "wiki" object`);
  const wiki = domain.wiki || (listed.length ? normalizeRepo(listed[0]) : {});
  domain.wiki = { ...wiki, path: wiki.path || 'wiki' };
  delete domain.repositories.wiki;
  for (const key of SHARED_FOLDERS) domain[key] = { ...(domain[key] || {}), path: domain[key]?.path || key };
}

/** Top-level folders that are Git submodules of the workspace when they declare a repo. */
export const SHARED_FOLDERS = ['artifacts', 'tasks'];

/** The wiki (when it is a repository declaration) followed by repositories.items. */
export function repositoryEntries(domain) {
  return [...(domain.wiki ? [domain.wiki] : []), ...(domain.repositories?.items || [])];
}

export const slashPath = (p) => `/${String(p).replace(/^\/+|\/+$/g, '')}/`;

export function declaredRepositories(domain) {
  return repositoryEntries(domain)
    .map(normalizeRepo).filter((repo) => repo.repo)
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function normalizeRepo(item) { return typeof item === 'string' ? { path: item } : item; }

export const slashTrim = (p) => String(p).replace(/^\/+|\/+$/g, '');
