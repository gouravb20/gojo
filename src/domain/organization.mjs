// The organization a workspace belongs to, and where that organization keeps
// its shared artifacts. The profile declares both; this module only reads.
// Layout: <gojo home>/<organization>/<workspace>, with the organization's
// artifacts clone next to the workspaces at <gojo home>/<organization>/artifacts.
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../core/files.mjs';
import { workspaceHome } from '../core/home.mjs';
import { isWithin, onDiskSpelling, realpathLoose, safeDomainPath } from '../core/paths.mjs';
import { activeProfileDir } from './profiles.mjs';
import { ORGANIZATION_ARTIFACTS, organizationNameProblem } from './organization-manifest.mjs';
import { rawDomain } from './store.mjs';
import { artifactsCloneAt } from '../workspace-owner.mjs';

export { ORGANIZATION_ARTIFACTS, organizationNameProblem } from './organization-manifest.mjs';

export const ARTIFACTS_MAX_FILE_MIB = 25;

/** The organization settings a profile folder declares: { name, declared, problem, artifacts: { repo, ref } | null }. */
export function profileOrganization(profileDir) {
  const manifest = readJson(path.join(profileDir, 'gojo.json'), {}) || {};
  const declared = manifest.organization !== undefined;
  const name = String(declared ? manifest.organization : manifest.name || '');
  const problem = organizationNameProblem(name);
  const artifacts = manifest.artifacts?.repo
    ? { repo: String(manifest.artifacts.repo), ref: String(manifest.artifacts.ref || 'main') }
    : null;
  return { name: problem ? null : name, declared, problem: problem ? `'${name}' ${problem}` : null, artifacts };
}

export const workspaceOrganization = (ws) => profileOrganization(activeProfileDir(ws));

/**
 * As it is spelled on disk: profiles that say `acme` and `ACME` name one folder where
 * the disk ignores case. So compare organizations by folder, not by name.
 */
export const organizationDir = (name) => onDiskSpelling(path.join(workspaceHome(), name));

export const organizationArtifactsDir = (name) => path.join(organizationDir(name), ORGANIZATION_ARTIFACTS);

/** The folder a workspace owns in its organization's artifacts repository, or null when nothing names one. */
export function artifactsFolder(raw) {
  const wanted = raw?.artifacts?.folder || raw?.teamName || '';
  return organizationNameProblem(wanted, { reserved: [] }) ? null : wanted;
}

/**
 * How a workspace uses its organization's artifacts repository, or null when it
 * does not: no profile declaration, or its own artifacts.repo (the opt-out).
 * Pure: nothing is cloned, linked or checked. `problem` says why it cannot work.
 *   { organization, repo, ref, folder, clone, dir, link, maxFileMiB, problem }
 * `clone` is the shared clone, `dir` this workspace's folder in it and `link`
 * the path inside the workspace (artifacts.path) that leads there.
 */
export function organizationArtifacts(ws, raw = rawDomain(ws)) {
  if (!raw || raw.artifacts?.repo) return null;
  const organization = workspaceOrganization(ws);
  if (!organization.artifacts) return null;
  const folder = artifactsFolder(raw);
  const { repo, ref } = organization.artifacts;
  const clone = organization.name ? organizationArtifactsDir(organization.name) : null;
  let problem = organization.problem && `the profile's organization ${organization.problem}`;
  if (!problem && !folder) problem = 'no folder name: set artifacts.folder (or teamName) in domain.json';
  if (!problem && fs.existsSync(path.join(organizationDir(organization.name), 'domain.json'))) {
    problem = `${organizationDir(organization.name)} is a workspace itself, so it cannot hold the organization's artifacts`;
  }
  return {
    organization: organization.name, repo, ref, folder, clone,
    dir: clone && folder ? path.join(clone, folder) : null,
    link: path.join(path.resolve(ws), String(raw.artifacts?.path || 'artifacts')),
    maxFileMiB: raw.artifacts?.maxFileMiB || ARTIFACTS_MAX_FILE_MIB,
    problem: problem || null,
  };
}

/** Whether the workspace's artifacts path is the link gojo made to its organization folder (and to nothing else). */
export function isArtifactsLink(ws, raw = rawDomain(ws)) {
  const file = path.join(path.resolve(ws), String(raw?.artifacts?.path || 'artifacts'));
  try { if (!fs.lstatSync(file).isSymbolicLink()) return false; } catch { return false; }
  const shared = organizationArtifacts(ws, raw);
  if (!shared || shared.problem) return false;
  // The folder itself must be real: a link inside the shared clone could lead anywhere.
  return isWithin(realpathLoose(shared.clone), realpathLoose(shared.dir)) && realpathLoose(shared.dir) === realpathLoose(file);
}

/**
 * Whether the artifacts path is still the link of the last sync, although
 * domain.json or the environment names another folder since (a git pull does
 * that), or none. It counts as the artifacts folder until the next sync. What
 * sync recorded is not enough, because a repository could bring such a file: the
 * link must lead to a folder at the top of an artifacts clone on this machine.
 */
export function isFormerArtifactsLink(ws, raw = rawDomain(ws)) {
  const value = String(raw?.artifacts?.path || 'artifacts');
  const file = path.resolve(ws, value);
  try {
    const record = readJson(path.join(ws, '.gojo', 'state', 'artifacts.json'), null);
    if (record?.link !== value || fs.readlinkSync(file) !== record.target || isArtifactsLink(ws, raw)) return false;
    const dir = path.resolve(fs.realpathSync(path.dirname(file)), record.target);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    return (!stat || stat.isDirectory()) && Boolean(artifactsCloneAt(path.dirname(dir)));
  } catch { return false; }
}

/**
 * The workspace's artifacts path. Like every path in domain.json it may not
 * leave the workspace through a link, except through the one gojo made itself.
 */
export function artifactsPath(ws, raw = rawDomain(ws)) {
  const value = String(raw?.artifacts?.path || 'artifacts');
  if (isArtifactsLink(ws, raw) || isFormerArtifactsLink(ws, raw)) return path.join(path.resolve(ws), value);
  const link = (() => { try { return fs.lstatSync(path.resolve(ws, value)).isSymbolicLink(); } catch { return false; } })();
  return safeDomainPath(ws, value, link ? 'artifacts.path (run gojo sync if gojo made this link)' : 'artifacts.path');
}
