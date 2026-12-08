import path from 'node:path';
import fs from 'node:fs';
import { fail, invocation, note, warn } from '../cli/output.mjs';
import { assertGitSource } from '../core/git.mjs';
import { assertWorkspaceDestination, finishRegistration, initDomain, repoNameFromGitUrl } from '../services/init.mjs';
import { posixPath } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { activeProfileName, resolveProfile } from '../domain/profiles.mjs';
import { ensureProfileSshKey, ensureSshAccess } from '../ssh/access.mjs';
import { sshHostsOf } from '../ssh.mjs';
import { readGojoSettings } from '../core/settings.mjs';
/**
 * gojo clone <git-url> [dir]: clone a team workspace and run its first sync.
 * The destination is `dir`, else <gojo home>/<repo-name> (the gojo home is
 * ~/gojo unless defaultGojoHome says otherwise). A workspace may live anywhere:
 * the registry stores its absolute path, and its profiles are detected from
 * that path. It may not live inside another workspace, where commands would
 * resolve to the outer one.
 */
export async function run(opts) {
  const url = opts.positionals[0] || fail('usage: gojo clone <git-url> [dir] [--branch NAME] [--default] [--trust]');
  const dirArg = opts.positionals[1];
  if (opts.home) warn('--home is deprecated since 0.17.0 and will be removed in a later minor release; gojo clone now puts the workspace in the gojo home by default');
  assertGitSource(url, 'workspace repository');
  let dest;
  if (dirArg) dest = path.resolve(dirArg);
  else {
    const name = repoNameFromGitUrl(url);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`cannot derive a directory name from the URL; pass one: gojo clone <git-url> <dir>`);
    dest = path.join(workspaceHome(), name);
  }
  dest = posixPath(dest);
  if (fs.existsSync(dest) && (!fs.statSync(dest).isDirectory() || fs.readdirSync(dest).length)) {
    fail(`${dest} already exists and is not empty; pick another directory, or cd there and run gojo init to use it as a workspace`);
  }
  const before = readGojoSettings();
  assertWorkspaceDestination(dest, before);
  // A private workspace repository needs a working key before the first byte is
  // fetched. The cloned domain.json is not there yet, so the key type comes
  // from --profile (else the machine's default environment), else the host:
  // Azure DevOps wants RSA, GitHub and others ed25519.
  if (sshHostsOf([url]).length) {
    ensureProfileSshKey(dest, opts, [url]);
    ensureSshAccess(dest, [url], { bundles: false });
  }
  opts.workspacePath = dest;
  invocation.workspaceOverride = dest;
  await initDomain({ ...opts, positionals: [url], scaffold: false });
  finishRegistration(dest, before, opts);
  try {
    // The environment is detected from the clone's own path, wherever that is.
    const { dir, info } = resolveProfile(dest);
    note(`environment: ${activeProfileName(dest)} (${info.kind}) at ${dir}`);
  } catch { /* sync already validated it; the report is only a convenience */ }
  note(`cloned into ${dest}; next: cd ${dest} && gojo doctor`);
}
