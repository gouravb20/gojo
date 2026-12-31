import path from 'node:path';
import os from 'node:os';
import { fail, invocation, note, warn } from '../cli/output.mjs';
import { assertWorkspaceDestination, claimName, detectInitProfile, detectLocalRepos, finishRegistration, initDomain, registryName } from '../services/init.mjs';
import { posixPath } from '../core/env.mjs';
import { onDiskSpelling } from '../core/paths.mjs';
import { currentDirectory, samePlace } from '../core/workspace.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { rawDomain } from '../domain/store.mjs';
import { branchSegment } from '../identity.mjs';
import { askText } from '../cli/prompt.mjs';

/** The team names the shared branch; ask before anything is written or fetched. */
async function askTeam(opts, suggested) {
  if (opts.team) { opts.team = branchSegment(opts.team, 'team name'); return; }
  if (opts.yes || !process.stdin.isTTY) return;
  const answer = await askText('Team name (shared branch)', suggested);
  opts.team = answer ? branchSegment(answer, 'team name') : '';
}
/**
 * gojo init: treat the current directory (or --workspace DIR) as a workspace.
 * Writes domain.json with the environment it finds, registers the directory and
 * runs the first sync. Existing checkouts are listed; --repos declares them
 * (which makes them read-only main clones, so it is never implicit).
 * `gojo init <url>` still works for now but is deprecated: use gojo clone.
 */
export async function run(opts) {
  if (opts.positionals[0]) {
    // Deprecation policy (README): keeps working, one stderr warning naming the replacement.
    warn('gojo init <url> is deprecated since 0.13.0 and will be removed in a later minor release; use gojo clone <url> instead (gojo init now turns the current directory into a workspace)');
    if (opts.team) opts.team = branchSegment(opts.team, 'team name'); // deprecated form: never prompts
    return initDomain(opts);
  }
  const ws = posixPath(onDiskSpelling(opts.workspacePath || currentDirectory() || '.'));
  if (samePlace(ws, os.homedir()) || path.dirname(ws) === ws) fail(`${ws} is too broad to be a workspace; cd into a project folder, or use gojo new`);
  const before = readGojoSettings();
  assertWorkspaceDestination(ws);
  claimName(registryName(ws, opts.name, before), ws);
  opts.workspacePath = ws;
  invocation.workspaceOverride = ws;
  const domain = rawDomain(ws);
  // A directory that already has a domain.json is registered as it is. Only a
  // new workspace asks for its team; the directory's name is the default.
  if (!domain) await askTeam(opts, path.basename(ws));
  else if (opts.team) opts.team = branchSegment(opts.team, 'team name');
  const repos = detectLocalRepos(ws);
  if (domain) {
    note(`${ws} already has a domain.json; registering it and syncing`);
  } else {
    const env = detectInitProfile(ws, opts);
    note(`environment: ${typeof env.value === 'string' ? env.value : env.value.name} (${env.why})`);
    opts.initProfile = env.value;
    if (repos.length && opts.repos) opts.initRepos = repos;
    else if (repos.length) {
      note(`found ${repos.length} existing checkout${repos.length === 1 ? '' : 's'}: ${repos.map((r) => r.path).join(', ')}`);
      note('not declared: gojo treats declared clones as read-only and moves work to worktrees; pass --repos to declare them');
    }
  }
  await initDomain({ ...opts, positionals: [], scaffold: true });
  finishRegistration(ws, before, opts);
  note(`${ws} is a workspace; next: gojo doctor`);
}
