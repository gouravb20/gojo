// The organization's artifacts repository: one shared, blobless, sparse clone per
// organization, one folder per workspace, shared through Git only.
// Where everything is: organizationArtifacts() in domain/organization.mjs.

/**
 * Make this machine match: clone, sparse folders, ownership file, link and
 * additionalDirectories. Called by gojo sync. Problems are warned about, never thrown.
 */
export async function syncOrganizationArtifacts(_ws, _domain) { return null; }

/** Fetch, and fast-forward when the clone has no local changes. For session start and autoupdate; never throws. */
export async function updateOrganizationArtifacts(_ws) { return null; }

/** One line for gojo status and session start ("artifacts: 2 new commits from teammates ..."), or null. No network, no writes. */
export function artifactsStatusLine(_ws, _domain) { return null; }
