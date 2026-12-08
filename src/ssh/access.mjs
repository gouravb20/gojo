// Every SSH remote the workspace and its profile will touch needs a working
// key. GitHub and Azure DevOps each register keys separately, so a profile that
// uses both needs both checked.
import path from 'node:path';
import os from 'node:os';
import { rawDomain } from '../domain/store.mjs';
import { SHARED_FOLDERS } from '../domain/load.mjs';
import { activeProfileDir, activeProfileName, namedProfile, profileDeclaration } from '../domain/profiles.mjs';
import { readJson } from '../core/files.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { PROFILE_SSH_DEFAULTS, generateSshKey, hasSshKeyOfType, localPublicKeys, probeSshHost, sshHostsOf, sshKeyPolicy, sshProblemText } from '../ssh.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
export const sshProbes = new Map();

/** Remote URLs declared by domain.json (and, once resolvable, the profile). */
export function declaredRemoteUrls(ws, { profile = false, bundles = true, plugins = true } = {}) {
  const domain = rawDomain(ws) || {};
  const urls = [];
  for (const item of domain.repositories?.items || []) if (item && typeof item === 'object') urls.push(item.repo);
  for (const key of ['wiki', ...SHARED_FOLDERS]) urls.push(domain[key]?.repo);
  if (bundles) for (const src of domain.mcp?.bundleSources || []) urls.push(src?.repository);
  // Git-sourced plugins (and an APM marketplace repo) are cloned by the same
  // sync: a private GitHub plugin repo needs a key just like the workspace.
  if (plugins) {
    try {
      const config = pluginConfig(ws);
      for (const p of config.plugins || []) if (p.kind === 'git-subdir') urls.push(p.repo);
      if (config.marketplace?.repo) urls.push(String(config.marketplace.repo).split('#')[0]);
    } catch { /* an unreadable plugin config is reported by the sync itself */ }
  }
  const declaration = profileDeclaration(ws);
  if (declaration && !['auto', 'bundled', 'home', 'workspace'].includes(declaration.source)) urls.push(declaration.source);
  if (profile) {
    const manifest = readJson(path.join(activeProfileDir(ws), 'gojo.json'), {});
    if (bundles) for (const src of manifest.bundleSources || []) urls.push(src?.repository);
  }
  return urls.filter((u) => typeof u === 'string' && u);
}

export function probeSshRemote(remote) {
  const key = `${remote.user}@${remote.host}:${remote.port}`;
  if (!sshProbes.has(key)) sshProbes.set(key, probeSshHost(remote));
  return sshProbes.get(key);
}

/**
 * Probe every SSH host the workspace needs. Returns rows
 * { label, status, text }; status 'ok' means authenticated, 'network' means
 * unreachable (advisory), anything else is a missing/rejected key.
 */
export function sshAccessRows(ws, extraUrls = [], { bundles = true, plugins = true } = {}) {
  const rows = [];
  const seen = new Set();
  const check = (urls) => {
    for (const remote of sshHostsOf(urls)) {
      const label = remote.provider ? `${remote.provider.label} (${remote.host})` : remote.host;
      if (seen.has(label)) continue;
      seen.add(label);
      const result = probeSshRemote(remote);
      rows.push({
        label, status: result.status,
        text: result.status === 'ok' ? `SSH access to ${label}`
          : result.status === 'network' ? `${label}: could not reach host to verify SSH access (${result.detail || 'network error'})`
            : sshProblemText(remote, result) });
    }
  };
  check([...extraUrls, ...(rawDomain(ws) ? declaredRemoteUrls(ws, { bundles, plugins }) : [])]);
  // The profile's own sources can only be read once it resolves, which for a
  // Git profile needs the access just checked.
  if (rawDomain(ws) && rows.every((r) => r.status === 'ok' || r.status === 'network')) {
    try { check(declaredRemoteUrls(ws, { profile: true, bundles, plugins })); } catch { /* an unresolvable profile is reported elsewhere */ }
  }
  return rows;
}

/** Stop before cloning when a needed SSH key is missing; offline hosts only warn. */
export function ensureSshAccess(ws, extraUrls = [], options = {}) {
  const rows = sshAccessRows(ws, extraUrls, options);
  for (const row of rows.filter((r) => r.status === 'network')) warn(row.text);
  const bad = rows.filter((r) => !['ok', 'network'].includes(r.status));
  // A host that rejects the key you have needs that key registered: show it so
  // it can be copied, instead of only saying where to paste it.
  const keys = bad.some((r) => r.status === 'denied') ? localPublicKeys() : [];
  if (keys.length) {
    note('public key(s) to register with the host above:');
    for (const k of keys) process.stdout.write(`\n  ${k.file}\n  ${k.key}\n`);
    process.stdout.write('\n');
  }
  if (bad.length) fail(`SSH access is not set up:\n  ${bad.map((r) => r.text).join('\n  ')}`);
}

/**
 * When the profile or the Git host asks for a key and this machine has no key
 * of that type, create one and print the public key to register. The key type
 * follows the profile's policy when it has one, else the hosts the workspace
 * will use (Azure DevOps: RSA; GitHub and others: ed25519). A key of another
 * type does not stop this: an ed25519 key for GitHub does not open Azure
 * DevOps. Runs before the SSH probe, which then reports the host as not
 * accepting the (new) key until it is added. On a fresh machine the workspace,
 * and so its domain.json, may not be cloned yet: `urls` names what is known.
 */
export function ensureProfileSshKey(ws, opts, urls = []) {
  const profile = opts.profile || activeProfileName(ws);
  const declaration = namedProfile(ws, profile);
  const dir = declaration?.dir;
  const remotes = sshHostsOf([...urls, ...(rawDomain(ws) ? declaredRemoteUrls(ws, { bundles: false, plugins: !opts.noPlugins }) : [])]);
  let policy;
  try { policy = sshKeyPolicy(profile, dir ? readJson(path.join(dir, 'gojo.json'), {}).ssh : undefined, remotes); }
  catch (e) { fail(`profile ${profile}: ${e.message}`); }
  // An explicit name that resolves to no profile and declares no key policy is
  // the caller's mistake, and saying so beats a keygen hint for an environment
  // that does not exist.
  if (opts.profile && !declaration && !Object.hasOwn(PROFILE_SSH_DEFAULTS, profile)) fail(`environment '${profile}' is not available (gojo profile list)`);
  if (!policy || hasSshKeyOfType(policy)) return;
  const comment = `${os.userInfo().username}@${os.hostname()} gojo:${profile}`;
  const r = generateSshKey({ policy, comment, interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY && !opts.yes) });
  if (r.status === 'no-keygen') fail('ssh-keygen not found. Install OpenSSH, then re-run.');
  if (r.status === 'failed') fail(`ssh-keygen failed: ${r.detail}`);
  if (r.status !== 'created') return;
  say(`created ${policy.keyType}${policy.bits ? `-${policy.bits}` : ''} SSH key for profile ${profile}: ${r.file}`);
  if (!r.passphrase) note('no passphrase was set; add one later with: ssh-keygen -p -f ' + r.file);
  note('public key - register it with each Git host (GitHub, Azure DevOps), then re-run:');
  process.stdout.write(`\n${r.publicKey}\n\n`);
}
