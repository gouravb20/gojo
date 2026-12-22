import path from 'node:path';
import fs from 'node:fs';
import { fail, invocation, note, warn } from '../cli/output.mjs';
import { assertGitSource } from '../core/git.mjs';
import { assertWorkspaceDestination, finishRegistration, initDomain, repoNameFromGitUrl } from '../services/init.mjs';
import { posixPath } from '../core/env.mjs';
import { workspaceHome } from '../core/home.mjs';
import { activeProfileDir, activeProfileName, resolveProfile } from '../domain/profiles.mjs';
import { branchSegment } from '../identity.mjs';
import { askText, askYes } from '../cli/prompt.mjs';
import { run as runSetup } from './setup.mjs';
import { missingInstallableTools } from '../services/setup.mjs';
import { detectGojoPlugin } from '../plugins/claude-code.mjs';
import { ensureProfileSshKey, ensureSshAccess } from '../ssh/access.mjs';
import { sshHostsOf } from '../ssh.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { readJson } from '../core/files.mjs';
import { findOnPath, mergeTools, pathWith, userToolDirs } from '../core/tools.mjs';
import { rawDomain } from '../domain/store.mjs';
import { normalizeRepo } from '../domain/load.mjs';
import { AZ_EXTENSION, AZ_EXTENSION_COMMAND, needsAzExtension } from '../host/az-extension.mjs';
import { collectTrustSurface, readTrust, recordTrust } from '../trust.mjs';
import { enableSourceMode, trustContext } from '../services/trust-gate.mjs';
import { stateDir, VERSION } from '../core/env.mjs';
/**
 * gojo clone <git-url> [dir]: clone a team workspace and run its first sync.
 * The destination is `dir`, else <gojo home>/<repo-name> (the gojo home is
 * ~/gojo unless defaultGojoHome says otherwise). A workspace may live anywhere:
 * the registry stores its absolute path, and its profiles are detected from
 * that path. It may not live inside another workspace, where commands would
 * resolve to the outer one.
 */
export async function run(opts) {
  const url = opts.positionals[0] || fail('usage: gojo clone <git-url> [dir] [--team NAME] [--profile NAME] [--branch NAME] [--default] [--review] [--trust] [--no-setup]');
  const dirArg = opts.positionals[1];
  if (opts.home) warn('--home is deprecated since 0.17.0 and will be removed in a later minor release; gojo clone now puts the workspace in the gojo home by default');
  assertGitSource(url, 'workspace repository');
  const repoName = repoNameFromGitUrl(url);
  // The team names the shared branch and, unless you give a directory, the
  // workspace directory. Ask before anything is fetched; a terminal answer
  // that is blank keeps the repository name and the repository's own branch.
  if (opts.team) opts.team = branchSegment(opts.team, 'team name');
  else if (!opts.yes && process.stdin.isTTY) {
    const suggested = /^[A-Za-z0-9._-]+$/.test(repoName) ? repoName : '';
    const answer = await askText('Team name (shared branch and directory)', suggested);
    opts.team = answer ? branchSegment(answer, 'team name') : '';
  }
  let dest;
  if (dirArg) dest = path.resolve(dirArg);
  else {
    const name = opts.team || repoName;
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
    await ensureProfileSshKey(dest, opts, [url]);
    await ensureSshAccess(dest, [url], { bundles: false, acceptHostKeys: opts.acceptHostKeys });
  }
  opts.workspacePath = dest;
  invocation.workspaceOverride = dest;
  // The clone is the consent: a short summary with a default of yes (--review
  // shows the full list and defaults to no; --trust or GOJO_TRUST=1 skips the question).
  await initDomain({ ...opts, positionals: [url], scaffold: false, cloneConsent: true });
  finishRegistration(dest, before, opts);
  adoptSourceTrust(dest);
  try {
    // The environment is detected from the clone's own path, wherever that is.
    const { dir, info } = resolveProfile(dest);
    note(`environment: ${activeProfileName(dest)} (${info.kind}) at ${dir}`);
  } catch { /* sync already validated it; the report is only a convenience */ }
  if (opts.noSetup) {
    note(`cloned into ${dest}; next: cd ${dest} && gojo setup${missingDeclaredTools(dest) ? ' --install-tools' : ''} && gojo doctor`);
    return;
  }
  note(`cloned into ${dest}`);
  // One command takes a fresh machine to a working workspace: continue into
  // setup here, after at most one combined question about what to install.
  await answerInstallQuestion(dest, opts);
  const exitBefore = process.exitCode;
  await runSetup({ ...opts, positionals: [], gitSsh: '', fromClone: true });
  if (process.exitCode && process.exitCode !== exitBefore) note(`setup reported problems; fix them, then run: cd ${dest} && gojo doctor`);
  else note(readyLine(dest));
}

/** The line that ends a clone: where to go and how to start the first task. */
function readyLine(ws) {
  const domain = rawDomain(ws) || {};
  const root = String(domain.repositories?.root || 'repos').replace(/^\/+|\/+$/g, '');
  const refs = (domain.repositories?.items || []).map(normalizeRepo).filter((item) => item?.repo && item.path)
    .map((item) => String(item.path).replace(/^\/+|\/+$/g, ''))
    .map((rel) => (rel.startsWith(`${root}/`) ? rel.slice(root.length + 1) : rel));
  // Names that exist, so the line can be pasted as it is; a workspace without repositories gets the placeholder.
  const repos = refs.length ? refs.slice(0, 2).join(',') : '<group/repo,...>';
  return `ready: cd ${ws} && gojo start <work-item> --repos ${repos}`;
}

/**
 * The one question of a clone: install what this machine is missing. It names
 * the declared tools that are not on PATH and the gojo Claude Code plugin when
 * it is not installed, and a yes sets the same consent --install-tools and
 * --install-plugin give. -y never answers it and without a terminal nothing is
 * installed (setup lists the missing tools instead). Nothing missing, no question.
 */
async function answerInstallQuestion(ws, opts) {
  const tools = missingInstallableTools(ws);
  const claudeComing = tools.some((tool) => tool.name === 'claude');
  let plugin = false;
  if (!opts.noPlugins && !opts.noAgents && rawDomain(ws)) {
    const detected = detectGojoPlugin({ cwd: ws });
    plugin = (detected.available && !detected.enabled && !detected.error) || (claudeComing && !detected.enabled);
  }
  // The azure-devops extension of az rides on the tools consent (--install-tools).
  const extension = needsAzExtension(rawDomain(ws) || {});
  const wantTools = (tools.length > 0 || extension) && !opts.installTools;
  const wantPlugin = plugin && !opts.installPlugin;
  if (!wantTools && !wantPlugin) return;
  if (opts.yes || !process.stdin.isTTY) return;
  for (const tool of wantTools ? tools : []) note(`    ${tool.name}: ${tool.install.join(' ')}`);
  if (wantTools && extension) note(`    ${AZ_EXTENSION} (az extension): ${AZ_EXTENSION_COMMAND}`);
  const names = [...tools.map((tool) => tool.name), ...(extension ? [`${AZ_EXTENSION} extension`] : [])];
  const parts = [];
  if (wantTools) parts.push(`${names.length} missing tool${names.length === 1 ? '' : 's'} (${names.join(', ')})`);
  if (wantPlugin) parts.push('the gojo Claude Code plugin');
  if (!(await askYes(`install ${parts.join(' and ')}?`, true))) return;
  if (wantTools) opts.installTools = true;
  if (wantPlugin) opts.installPlugin = true;
}

/**
 * A workspace that was just cloned and accepted follows its team branch from
 * here on: later changes that match origin are accepted without asking (see
 * gojo trust --mode). Quietly stays strict when it cannot be bound to a branch.
 */
function adoptSourceTrust(ws) {
  try {
    const surface = collectTrustSurface(trustContext(ws, {}));
    const store = readTrust({ stateDir: stateDir() });
    if (store.corrupt || !surface.resolvable) return;
    // A workspace that runs nothing yet has no record; give it one so a later
    // change arrives as a change to a trusted workspace.
    if (!store.records[surface.workspace]) recordTrust({ stateDir: stateDir(), surface, trustedBy: 'new', cliVersion: VERSION });
    const result = enableSourceMode(ws);
    if (result.ok) note(`trust mode: source (changes merged into ${result.branch} are accepted without asking; gojo trust --mode strict to ask every time)`);
  } catch { /* strict stays; gojo trust --show names the mode */ }
}

/** Whether a tool the workspace or its environment declares is not on PATH (a lookup only; nothing runs). */
function missingDeclaredTools(ws) {
  try {
    const profileTools = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {}).tools;
    const declared = mergeTools(Array.isArray(profileTools) ? profileTools : [], rawDomain(ws)?.tools || []);
    const searchPath = pathWith(process.env.PATH || '', userToolDirs());
    return declared.some((tool) => Array.isArray(tool?.check) && typeof tool.check[0] === 'string' && !findOnPath(tool.check[0], searchPath));
  } catch { return false; }
}
