import fs from 'node:fs';
import path from 'node:path';
import { cfg, inMsys } from '../core/env.mjs';
import { fail, invocation, note, say, softly, warn } from '../cli/output.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { assertNoClaudeHomeShim } from '../host/guards.mjs';
import { rawDomain, readDomainLock } from '../domain/store.mjs';
import { ensureDomainIgnores, ensureWorkspaceGit, recordsLocalCommit, syncSubmodules } from '../domain/workspace-git.mjs';
import { readGojoSettings, updateGojoSettings, usernameOverride } from '../core/settings.mjs';
import { ensureProfileSshKey, ensureSshAccess } from '../ssh/access.mjs';
import { spawnSync } from 'node:child_process';
import { assertGitSource, gitText } from '../core/git.mjs';
import { gojoCheckout } from '../gojo-branch.mjs';
import { setupProfile, offerUserScopeHooks, offerAzExtension, runEnvironmentChecks, setupDeclaredTools } from '../services/setup.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { lockedPluginMismatches, preparePlugins } from '../plugins/stage.mjs';
import { gateWorkspaceTrust } from '../services/trust-gate.mjs';
import { offerMissingMcpCredentials, syncClients } from '../mcp/control.mjs';
import { syncBundleSourcesForSetup } from '../mcp/bundles.mjs';
import { installHerdr, installOrca } from '../host/orca.mjs';
import { syncDomainApmPackages, syncPlugins } from '../services/sync.mjs';
import { loadDomain } from '../domain/load.mjs';
import { builtInGojoHome } from '../core/home.mjs';
import { offerGojoPlugin } from '../plugins/gojo-install.mjs';
export async function run(opts) {
  if (inMsys) fail('Git Bash/MSYS is not supported; use WSL2 or PowerShell/cmd.');
  const ws = workspaceDir();
  assertNoClaudeHomeShim(ws);
  // Deprecated since 0.16.1: cloning the workspace is gojo clone's job. The flag
  // and the two config keys keep working for now and are not written any more.
  const urlSource = opts.gitSsh ? '--git-ssh' : cfg('GOJO_GIT_SSH') ? 'GOJO_GIT_SSH' : cfg('AGENT_WORKSPACE_GIT_SSH') ? 'AGENT_WORKSPACE_GIT_SSH' : '';
  const url = opts.gitSsh || cfg('GOJO_GIT_SSH') || cfg('AGENT_WORKSPACE_GIT_SSH');
  if (urlSource) warn(`${urlSource} is deprecated since 0.16.1 and will be removed in a later minor release; use gojo clone <url> to clone a workspace (gojo setup now prepares one that exists)`);
  say(`workspace: ${ws}`);
  // The gojo home is where gojo clone and gojo new put workspaces. Record it
  // once so it is a visible, changeable setting rather than an unwritten default.
  if (!cfg('GOJO_WORKSPACE_HOME', '') && !readGojoSettings().defaultGojoHome) {
    updateGojoSettings((settings) => ({ ...settings, defaultGojoHome: builtInGojoHome() }));
    note(`gojo home: ${builtInGojoHome()} (change it with gojo settings set defaultGojoHome <dir>)`);
  }
  const existingDomain = rawDomain(ws);
  if (existingDomain) ensureWorkspaceGit(ws, existingDomain, { username: usernameOverride(opts) });
  await ensureProfileSshKey(ws, opts, url ? [url] : []);
  await ensureSshAccess(ws, url ? [url] : [], { bundles: false, plugins: !opts.noPlugins, acceptHostKeys: opts.acceptHostKeys });

  if (fs.existsSync(path.join(ws, '.git')) && rawDomain(ws)?.repositories?.submodules === false) {
    note('inventory-only workspace; skipping submodule checkout');
  } else if (fs.existsSync(path.join(ws, '.git'))) {
    note('already a git clone; initialising submodules');
    // `submodule update` checks out the recorded commit, which would take a clone off its local gojo branch.
    const paths = (gitText(ws, ['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']) || '').split('\n').filter(Boolean).map((line) => line.replace(/^submodule\..*?\.path /, ''));
    const isGitlink = (rel) => (gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ');
    // Nor may it check out a local gojo commit that a routine `git add -A` recorded.
    const keep = new Set(paths.filter((rel) => fs.existsSync(path.join(ws, rel, '.git')) && (gojoCheckout(path.join(ws, rel)) || recordsLocalCommit(ws, rel))));
    const only = keep.size ? ['--', ...paths.filter((rel) => isGitlink(rel) && !keep.has(rel))] : [];
    const r = only.length === 1 ? { status: 0 } : spawnSync('git', ['-C', ws, 'submodule', 'update', '--init', ...only], { stdio: 'inherit' });
    if (r.status !== 0) warn('submodule update failed; re-run later with git submodule update --init');
  } else if (!url) {
    warn(`no workspace at ${ws}, so nothing was cloned.`);
    note('clone a team workspace with: gojo clone <git-url>   (or create one with gojo new)');
  } else {
    if (fs.existsSync(ws) && fs.readdirSync(ws).length) {
      fail(`${ws} exists and is not empty but is not a git clone. Move it aside or set GOJO_WORKSPACE elsewhere.`);
    }
    say(`cloning agent workspace: ${url}`);
    assertGitSource(url, 'agent workspace');
    const r = spawnSync('git', ['clone', '--', url, ws], {
      stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.status !== 0) fail('git clone failed (check SSH access and that the URL is the SSH form)');
    await ensureSshAccess(ws, [], { bundles: false, plugins: !opts.noPlugins, acceptHostKeys: opts.acceptHostKeys }); // the clone brought the domain: its repositories may use other hosts
    // Same rule as gojo init: an inventory-only superproject must not check
    // out its gitlinks; submodule-mode domains initialize after the clone.
    if (rawDomain(ws)?.repositories?.submodules !== false) syncSubmodules(ws);
  }

  if (fs.existsSync(ws)) {
    if (fs.existsSync(path.join(ws, '.gojo'))) note('.gojo/ present');
    else if (fs.existsSync(path.join(ws, '.agent-workspace'))) note('legacy .agent-workspace/ present (rename it to .gojo when ready)');
    else warn('this workspace has no .gojo/ directory');

    // Local-only state stays out of git without editing the repo's .gitignore.
    for (const d of ['.gojo', '.claude']) fs.mkdirSync(path.join(ws, d), { recursive: true });
    const exclude = path.join(ws, '.git', 'info', 'exclude');
    if (fs.existsSync(path.dirname(exclude))) {
      const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      if (!cur.split(/\r?\n/).includes('.claude/')) fs.appendFileSync(exclude, '\n.claude/\n');
    }
    if (!rawDomain(ws)) note('no domain.json yet; run gojo init in the workspace directory to create it');
    const name = spawnSync('git', ['-C', ws, 'config', 'user.name'], { encoding: 'utf8' }).stdout?.trim();
    if (!name) note("git identity not set in this workspace; set user.name/user.email before committing");
  }

  await setupProfile(ws, opts);
  const preparedPlugins = !opts.noPlugins && pluginConfig(ws).plugins?.length ? prepareSetupPlugins(ws) : null;
  await gateWorkspaceTrust(ws, opts);
  // Offer to fill missing credentials before clients/gateway start (TTY only;
  // -y and non-interactive runs keep the 'gojo add-mcp' hint).
  // gojo clone already asked for them once; a blank answer there is final.
  if (!opts.noMcp) await offerMissingMcpCredentials(ws, { interactive: !opts.yes && !opts.fromClone });
  if (!opts.noMcp && !(await syncClients(ws, { nestedTrust: true }))) process.exitCode = 1;
  syncBundleSourcesForSetup(ws, opts);

  // Tools the environment declares are installed here, in the machine-preparing
  // command only; the checks below stay advisory.
  await setupDeclaredTools(ws, opts);
  await offerAzExtension(ws, opts);
  await runEnvironmentChecks(ws, opts);
  // Run after declared tools: a fresh setup may have just installed Claude.
  if (rawDomain(ws)) await offerGojoPlugin(ws, { ...opts, command: 'setup' });

  // The compatibility flags are explicit opt-ins; normal setup never probes or installs these tools.
  if (opts.orca) installOrca();
  if (opts.herdr) installHerdr();

  if (rawDomain(ws)) ensureDomainIgnores(ws);
  if (preparedPlugins) {
    const previousSoftErrors = invocation.softErrors;
    invocation.softErrors = true;
    try { syncPlugins({ ws, prepared: preparedPlugins }); } catch (e) { warn(`mandatory plugins not synced: ${e.message}`); process.exitCode = 1; } finally { invocation.softErrors = previousSoftErrors; }
  }
  // The workspace's own APM skills (domain.json skills, source apm): the first
  // sync of gojo clone leaves them, like the plugins, for setup when APM is
  // not installed yet.
  if (!opts.noPlugins && (rawDomain(ws)?.skills || []).some((item) => item?.source === 'apm')) {
    try { softly(() => syncDomainApmPackages(loadDomain(ws), ws)); } catch (e) { warn(`workspace APM skills not installed: ${e.message}`); process.exitCode = 1; }
  }

  await offerUserScopeHooks(ws, opts);

  process.stdout.write(`
Done. Workspace: ${ws}
  Optional tools (not required): Orca (gojo orca install), herdr (gojo herdr)
`);
}

/**
 * Stage the mandatory plugins at the commits domain.lock.json pins, as gojo
 * sync does, so setup on a fresh machine installs what the team locked. A
 * lock that no longer matches plugins.json (being edited) falls back to the
 * declared refs with a warning instead of stopping setup.
 */
function prepareSetupPlugins(ws) {
  const lock = rawDomain(ws) ? readDomainLock(ws, false) : null;
  if (!lock) return preparePlugins({ ws });
  // Only a lock that no longer matches plugins.json falls back; any other
  // staging failure (a locked commit that is gone, the network) stops setup.
  const mismatched = lockedPluginMismatches(pluginConfig(ws), lock);
  if (mismatched.length) {
    warn(`domain.lock.json does not match plugins.json for ${mismatched.join(', ')}; installing the declared plugin refs instead (gojo sync --update-lock pins them)`);
    return preparePlugins({ ws });
  }
  return preparePlugins({ ws, lock });
}
