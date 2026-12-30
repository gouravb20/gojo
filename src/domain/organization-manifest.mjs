// The organization fields of a profile manifest (gojo.json): what they may hold.
// Apart from organization.mjs, which resolves profiles, so profiles.mjs can use it.
import { gitRefProblem, gitSourceProblem } from '../core/git.mjs';

/** The folder of <gojo home>/<organization>/ that holds the shared artifacts clone, never a workspace. */
export const ORGANIZATION_ARTIFACTS = 'artifacts';

/** Why a name cannot be one folder of the gojo home or of an organization, or null. It comes from shared files. */
export function organizationNameProblem(name, { reserved = [ORGANIZATION_ARTIFACTS] } = {}) {
  if (typeof name !== 'string' || !name) return 'must not be empty';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) || name.endsWith('.')) {
    return 'must be one folder name (letters, digits, dots, dashes and underscores, starting with a letter or digit)';
  }
  if (reserved.some((r) => r.toLowerCase() === name.toLowerCase())) return 'is a name gojo reserves inside an organization folder';
  return null;
}

/** What is wrong with the organization fields of a profile manifest. */
export function organizationManifestProblems(manifest) {
  const problems = [];
  if (manifest.organization !== undefined) {
    const problem = typeof manifest.organization === 'string' ? organizationNameProblem(manifest.organization) : 'must be a string';
    if (problem) problems.push(`organization ${problem}`);
  }
  if (manifest.artifacts !== undefined) {
    const value = manifest.artifacts;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [...problems, 'artifacts must be an object'];
    for (const key of Object.keys(value)) if (!['repo', 'ref'].includes(key)) problems.push(`unsupported artifacts setting '${key}'`);
    const source = typeof value.repo === 'string' && value.repo ? gitSourceProblem(value.repo) : 'must be a Git URL';
    if (source && source !== 'file') problems.push(`artifacts.repo ${source}`);
    if (value.ref !== undefined) {
      const ref = typeof value.ref === 'string' ? gitRefProblem(value.ref) : 'must be a branch name';
      if (ref) problems.push(`artifacts.ref ${ref}`);
    }
  }
  return problems;
}
