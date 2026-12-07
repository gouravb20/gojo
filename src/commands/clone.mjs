import path from 'node:path';
import fs from 'node:fs';
import { fail, invocation, note } from '../cli/output.mjs';
import { assertGitSource } from '../core/git.mjs';
import { assertWorkspaceDestination, finishRegistration, initDomain, repoNameFromGitUrl } from '../services/init.mjs';
import { posixPath, workspaceHome } from '../core/env.mjs';
import { currentDirectory } from '../core/workspace.mjs';
import { readGojoSettings } from '../core/settings.mjs';
/**
 * gojo clone <git-url> [dir]: clone a team workspace and run its first sync.
 * The destination is `dir`, else ./<repo-name> in the directory the command runs
 * in, else (--home) <gojo directory>/<repo-name>. A workspace may live anywhere:
 * the registry stores its absolute path. It may not live inside another
 * workspace, where commands would resolve to the outer one.
 */
export async function run(opts) {
  const url = opts.positionals[0] || fail('usage: gojo clone <git-url> [dir] [--home] [--branch NAME] [--default] [--trust]');
  const dirArg = opts.positionals[1];
  if (opts.home && dirArg) fail('--home and an explicit directory are mutually exclusive');
  assertGitSource(url, 'workspace repository');
  let dest;
  if (dirArg) dest = path.resolve(dirArg);
  else {
    const name = repoNameFromGitUrl(url);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`cannot derive a directory name from the URL; pass one: gojo clone <git-url> <dir>`);
    dest = path.join(opts.home ? workspaceHome() : path.resolve(currentDirectory() || '.'), name);
  }
  dest = posixPath(dest);
  if (fs.existsSync(dest) && (!fs.statSync(dest).isDirectory() || fs.readdirSync(dest).length)) {
    fail(`${dest} already exists and is not empty; pick another directory, or cd there and run gojo init to use it as a workspace`);
  }
  const before = readGojoSettings();
  assertWorkspaceDestination(dest, before);
  opts.workspacePath = dest;
  invocation.workspaceOverride = dest;
  await initDomain({ ...opts, positionals: [url], scaffold: false });
  finishRegistration(dest, before, opts);
  note(`cloned into ${dest}; next: cd ${dest} && gojo doctor`);
}
