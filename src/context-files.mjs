// The files gojo writes in a workspace's shared context folder: README.md once,
// and repos.md, generated from domain.json alone so that it is byte-identical on
// every machine.

/** The text of repos.md: repository, purpose, declared branch and docs folder. From domain.json only. */
export function renderReposFile(_domain) { return ''; }

/** Write repos.md when it differs; returns the workspace-relative path written, or null. */
export function writeReposFile(_ws, _domain) { return null; }

/** For a new workspace: README.md, workspace.md, architecture.md, glossary.md, decisions/ and repos.md. Never overwrites. */
export function scaffoldContext(_ws, _domain) { return []; }
