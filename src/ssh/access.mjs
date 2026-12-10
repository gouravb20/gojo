// Every SSH remote the workspace and its profile will touch needs a working
// key. GitHub and Azure DevOps each register keys separately, so a profile that
// uses both needs both checked.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { rawDomain } from '../domain/store.mjs';
import { SHARED_FOLDERS } from '../domain/load.mjs';
import { activeProfileDir, activeProfileName, bundledProfileDir, homeProfileDir, namedProfile, profileDeclaration } from '../domain/profiles.mjs';
import { readJson } from '../core/files.mjs';
import { safeDomainPath, simpleName } from '../core/paths.mjs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { acceptHostKeys, existingProviderKey, generateSshKey, hasSshKeyOfType, localPublicKeys, pinBlockLines, probeSshHost, sshHostsOf, sshKeyExists, sshKeyFileName, sshKeyPolicy, sshKeyTargets, sshProblemText } from '../ssh.mjs';
import { addPinBlocks, gojoPins, otherIdentityFiles, tilde, userPinnedIdentity } from './config.mjs';
import { applyIdentityExclusion, configuredIdentities, describeExclusion, identityEntries, planIdentityExclusion } from './entries.mjs';
import { askChoice, askYes } from '../cli/prompt.mjs';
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

/** `{ name, exists, pinned }` for the key actually configured for a provider. */
export function providerKeyState(provider) {
  if (!provider) return null;
  const existing = existingProviderKey(provider);
  const pinned = gojoPins().get(provider.id);
  const target = sshKeyTargets(undefined, [{ provider }])[0];
  const generic = sshKeyFileName(target.policy);
  // Failure text and the public key to register must name the user's configured
  // identity, not an unrelated generic key that happens to exist beside it.
  const configured = configuredIdentities(target.hosts[0])
    .map((entry) => path.basename(entry.path))
    .find((name) => sshKeyExists(name));
  const name = configured || pinned || existing || (generic && sshKeyExists(generic) ? generic : target.name);
  return { name, exists: sshKeyExists(name), pinned: !!pinned || !!configured };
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
        label, status: result.status, remote,
        text: result.status === 'ok' ? `SSH access to ${label}`
          : result.status === 'network' ? `${label}: could not reach host to verify SSH access (${result.detail || 'network error'})`
            : sshProblemText(remote, result, providerKeyState(remote.provider)) });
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

/**
 * Stop before cloning when a needed SSH key is missing; offline hosts only
 * warn. Host keys ssh has not seen yet are offered for ~/.ssh/known_hosts
 * first (shown with their fingerprints; a yes on a terminal, or
 * --accept-host-keys), so the access check does not fail on trust-on-first-use.
 */
export async function ensureSshAccess(ws, extraUrls = [], options = {}) {
  const urls = [...extraUrls, ...(rawDomain(ws) ? declaredRemoteUrls(ws, { bundles: options.bundles !== false, plugins: options.plugins !== false }) : [])];
  await acceptHostKeys(sshHostsOf(urls).map((r) => ({ host: r.host, port: r.port })), {
    explicit: !!options.acceptHostKeys, ask: askYes,
  });
  const rows = sshAccessRows(ws, extraUrls, options);
  for (const row of rows.filter((r) => r.status === 'network')) warn(row.text);
  const bad = rows.filter((r) => !['ok', 'network'].includes(r.status));
  // A host that rejects the key you have needs that key registered: show it so
  // it can be copied, instead of only saying where to paste it.
  const denied = bad.filter((r) => r.status === 'denied');
  const states = denied.map((r) => providerKeyState(r.remote.provider));
  // When every rejecting host has a key of its own, show those keys; otherwise every key here.
  const keys = !denied.length ? [] : localPublicKeys({ names: states.every((k) => k?.exists) ? states.map((k) => k.name) : undefined });
  if (keys.length) {
    note('public key(s) to register with the host above:');
    for (const k of keys) process.stdout.write(`\n  ${k.file}\n  ${k.key}\n`);
    process.stdout.write('\n');
  }
  if (bad.length) fail(`SSH access is not set up:\n  ${bad.map((r) => r.text).join('\n  ')}`);
}

/**
 * Prepare the SSH keys the workspace's remotes need.
 *
 * GitHub and Azure DevOps each get a block in ~/.ssh/config that offers each
 * host only its own key (ssh/config.mjs). An existing key is reused rather
 * than regenerated: the provider's dedicated key (~/.ssh/id_ed25519_github,
 * ~/.ssh/id_rsa_azure_devops), a key the user's config already names, or the
 * usual ~/.ssh/id_ed25519 / ~/.ssh/id_rsa. Only when no suitable key exists is
 * a new dedicated one proposed. A host the user's own ssh config already gives
 * a key of its own is left alone. Other hosts share one key, ~/.ssh/id_<type>,
 * as before; the environment's `ssh` block may set the key type for all of them.
 *
 * Creating a key or editing ~/.ssh/config changes the machine, so it happens
 * only after an explicit yes on a terminal (the default is no) or with
 * --create-ssh-key; -y never counts. ssh-keygen needs the terminal for the
 * passphrase, so --create-ssh-key without one refuses when a key must be
 * created; adding a config entry for a key that exists needs no terminal.
 * Runs before the SSH probe, which reports a missing key or one that the host
 * has not accepted yet.
 * On a fresh machine the workspace, and so its domain.json, may not be cloned
 * yet: `urls` names what is known.
 */
export async function ensureProfileSshKey(ws, opts, urls = []) {
  const profile = opts.profile || activeProfileName(ws);
  if (!simpleName(profile)) fail(`environment '${profile}' is not available (gojo profile list)`);
  // Only inspect local manifests here: a Git-sourced profile may itself need
  // the SSH access this code is preparing.
  const active = profileDeclaration(ws);
  let dir;
  if (opts.profile || !active || active.source === 'auto') dir = namedProfile(ws, profile)?.dir;
  else if (active.source === 'workspace') dir = safeDomainPath(ws, active.path || '.gojo/profile', 'profile.path');
  else if (active.source === 'bundled') dir = bundledProfileDir(profile);
  else if (active.source === 'home') dir = homeProfileDir(profile);
  if (opts.profile && !dir) fail(`environment '${profile}' is not available (gojo profile list)`);
  const remotes = sshHostsOf([...urls, ...(rawDomain(ws) ? declaredRemoteUrls(ws, { bundles: false, plugins: !opts.noPlugins }) : [])]);
  const manifestSsh = dir ? readJson(path.join(dir, 'gojo.json'), {})?.ssh : undefined;
  let targets;
  try { targets = sshKeyTargets(manifestSsh, remotes); }
  catch (e) { fail(`profile ${profile}: ${e.message}`); }
  const context = { profile, manifestSsh, explicit: !!opts.createSshKey, tty: !!(process.stdin.isTTY && process.stdout.isTTY) };
  const providers = targets.filter((t) => t.pin);
  if (providers.length) await ensureProviderKeys(providers, context);
  const generic = targets.find((t) => !t.pin);
  if (generic) await ensureGenericKey(generic, context);
}

const kindOf = (policy) => (policy.bits ? `${policy.keyType}-${policy.bits}` : policy.keyType);
const keygenCommand = (t) => `ssh-keygen -t ${t.policy.keyType}${t.policy.bits ? ` -b ${t.policy.bits}` : ''} -f ~/.ssh/${t.name}`;
const keygenComment = (profile, id) => `${os.userInfo().username}@${os.hostname()} gojo:${profile}:${id}`;
const PUBLIC_TYPE = { ed25519: 'ssh-ed25519', rsa: 'ssh-rsa' };

/** Check the public half only: a file named id_rsa may not actually contain RSA. */
function publicKeyHasType(file, type) {
  try { return fs.readFileSync(`${file}.pub`, 'utf8').trim().startsWith(`${type} `); }
  catch { return false; }
}

/**
 * Which existing key a provider should use, so no new key is created when one
 * is already there: its own dedicated key, then a key the user's ssh config
 * names for the host, then ~/.ssh/id_<type>, then another local key of the
 * right type (the public half says which type it is; private keys are never
 * read). With several to choose from the user picks on a terminal; otherwise
 * the dedicated key is proposed, to be created as before.
 */
async function providerKeyChoice(t, { tty }) {
  if (sshKeyExists(t.name)) return { name: t.name };
  const type = PUBLIC_TYPE[t.policy.keyType];
  const configured = configuredIdentities(t.hosts[0]).find((entry) => publicKeyHasType(entry.path, type)
    && sshKeyExists(path.basename(entry.path)));
  if (configured) return { name: path.basename(configured.path), reason: 'your ssh config already names it' };
  const generic = sshKeyFileName(t.policy);
  if (generic && sshKeyExists(generic) && publicKeyHasType(path.join(os.homedir(), '.ssh', generic), type)) {
    return { name: generic, reason: 'it already exists' };
  }
  const others = localPublicKeys().filter((k) => k.file !== `${t.name}.pub` && k.key.startsWith(`${type} `)).map((k) => k.file.slice(0, -4));
  if (others.length === 1) return { name: others[0], reason: 'it already exists' };
  if (others.length > 1 && tty) {
    const create = `create a new key at ~/.ssh/${t.name}`;
    const picked = await askChoice(`which key should ${t.label} use?`, [...others.map((n) => `~/.ssh/${n}`), create], `~/.ssh/${others[0]}`);
    if (picked !== create) return { name: path.basename(picked), reason: 'you chose it' };
  }
  return { name: t.name };
}

/** One key and one ~/.ssh/config entry per provider, so each host is offered only its own key. */
async function ensureProviderKeys(targets, { profile, explicit, tty }) {
  const pins = gojoPins();
  const work = [];
  for (const t of targets) {
    const managed = pins.has(t.id);
    if (!managed) {
      const own = userPinnedIdentity(t.hosts[0]);
      if (own) { note(`${t.hosts[0]} already uses ${tilde(own)} from your ssh config; left as it is`); continue; }
      if (own === null) { note(`could not read your ssh configuration (ssh -G ${t.hosts[0]} failed); not changing it`); continue; }
    }
    const choice = managed ? { name: pins.get(t.id) } : await providerKeyChoice(t, { tty });
    const target = { ...t, name: choice.name };
    if (choice.reason) say(`${t.label}: using ~/.ssh/${choice.name} (${choice.reason}); no new key is needed`);
    work.push({ t: target, managed, keyExists: sshKeyExists(choice.name) });
  }
  const needKey = work.filter((w) => !w.keyExists);
  if (!needKey.length && work.every((w) => w.managed)) {
    // Already set up: the only thing left to offer is making the pins exclusive.
    await offerExclusivePins(work.filter((w) => w.keyExists).map((w) => w.t), { tty });
    return;
  }
  if (needKey.length && !tty && explicit) {
    fail(`--create-ssh-key needs a terminal: ssh-keygen asks for a passphrase there. Create the key${needKey.length > 1 ? 's' : ''} with:\n  ${needKey.map((w) => keygenCommand(w.t)).join('\n  ')}`);
  }
  // Without a terminal and without --create-ssh-key nothing changes; the access
  // check that follows names the commands for each host.
  if (!tty && !explicit) return;
  const created = [];
  for (const w of needKey) {
    const { t } = w;
    if (!explicit && !(await askYes(`create a new ${kindOf(t.policy)} SSH key for ${t.label} at ~/.ssh/${t.name}?`, false))) {
      note(`to create the ${t.label} key yourself, run: ${keygenCommand(t)}`);
      continue;
    }
    const r = generateSshKey({ policy: t.policy, comment: keygenComment(profile, t.id), name: t.name });
    if (r.status === 'no-keygen') fail('ssh-keygen not found. Install OpenSSH, then re-run.');
    if (r.status === 'failed') fail(`ssh-keygen failed: ${r.detail}`);
    if (r.status !== 'created') continue;
    w.keyExists = true;
    created.push({ t, file: r.file, publicKey: r.publicKey });
    say(`created ${kindOf(t.policy)} SSH key for ${t.label}: ${r.file}`);
  }
  let toPin = work.filter((x) => !x.managed && x.keyExists).map((x) => x.t);
  if (toPin.length && !explicit) {
    const question = toPin.length === 1
      ? `offer only ~/.ssh/${toPin[0].name} to ${toPin[0].hosts.join(' and ')}, by adding it to ~/.ssh/config?`
      : `offer each key only to its own hosts (${toPin.map((t) => `${t.hosts[0]}: ~/.ssh/${t.name}`).join(', ')}), by adding them to ~/.ssh/config?`;
    if (!(await askYes(question, false))) {
      note(`to do it yourself, add to ~/.ssh/config:\n${toPin.map((t) => pinBlockLines(t.provider, t.name).map((line) => `    ${line}`).join('\n')).join('\n')}`);
      toPin = [];
    }
  }
  const pinnedNow = work.filter((w) => w.managed && w.keyExists).map((w) => w.t);
  if (toPin.length) {
    try {
      const r = addPinBlocks(toPin);
      if (r.added.length) say(`${r.added.map((t) => t.label).join(' and ')}: added to ${tilde(r.file)}, so ssh offers each host only its key`);
      pinnedNow.push(...r.added);
    } catch (e) {
      warn(`could not update ~/.ssh/config (${e.message}); add the entries by hand:`);
      for (const t of toPin) process.stdout.write(`\n${pinBlockLines(t.provider, t.name).map((line) => `    ${line}`).join('\n')}\n`);
    }
  }
  // A pin adds a key, but IdentityFile lines accumulate: another entry may
  // still offer its own key to the same host. Offer to fix that entry too.
  await offerExclusivePins(pinnedNow, { tty, defer: new Set(created.map((c) => c.t.id)) });
  for (const c of created) {
    note(`public key for ${c.t.label} - register it at ${c.t.provider.addKey}, then re-run:`);
    process.stdout.write(`\n${c.publicKey}\n\n`);
  }
  if (created.length) note(`if you gave a key a passphrase, load it once so checks can use it: ssh-add ${created.map((c) => `~/.ssh/${c.t.name}`).join(' ')}`);
}

/**
 * After pinning, ssh may still offer another entry's key to the same host
 * (IdentityFile lines add up). Find those entries - in ~/.ssh/config or an
 * Included file - show the exact lines, and with a yes edit only them so the
 * pinned hosts get just their own key. Without a terminal, or when the answer
 * is no, nothing is edited and the warning names what is still offered.
 * Entries are coalesced across providers: one shared line gets one edit whose
 * replacement negates every affected provider's hosts. `defer` names providers
 * whose key was created in this run and is not registered yet.
 */
async function offerExclusivePins(targets, { tty, defer = new Set() }) {
  const groups = new Map();
  for (const t of targets) {
    for (const host of t.hosts) {
      const atHost = { ...t, hosts: [host] };
      const others = otherIdentityFiles(atHost);
      for (const file of others) {
        for (const entry of identityEntries(host, { file })) {
          const key = `${path.resolve(entry.file)}:${entry.line}`;
          if (!groups.has(key)) groups.set(key, { entry, hosts: new Set(), targets: new Map() });
          const group = groups.get(key);
          for (const pinnedHost of t.hosts) group.hosts.add(pinnedHost);
          group.targets.set(t.id, t);
        }
      }
    }
  }
  const plans = [...groups.values()].map((group) => {
    const deferred = [...group.targets.keys()].filter((id) => defer.has(id));
    const plan = deferred.length
      ? { edits: [], skipped: [{ entry: group.entry, reason: 'a key for these hosts was created in this run and is not registered yet; register it, then re-run' }] }
      : planIdentityExclusion([group.entry], [...group.hosts]);
    return { ...group, plan };
  });
  const skipped = plans.filter((p) => p.plan.skipped.length);
  if (skipped.length) {
    note('some entries in your ssh config were left alone:');
    for (const p of skipped) {
      process.stdout.write(`${describeExclusion({ edits: [], skipped: p.plan.skipped }, { tilde }).join('\n')}\n`);
    }
  }
  const editable = plans.filter((p) => p.plan.edits.length);
  if (tty && editable.length) {
    note('your ssh config also offers another key to the pinned hosts; this is what would change:');
    for (const p of editable) process.stdout.write(`${describeExclusion(p.plan, { tilde }).join('\n')}\n`);
    if (await askYes('edit only these entries so each pinned host is offered just its own key? (a backup is kept)', false)) {
      for (const p of editable) {
        try {
          const { changed, backups } = applyIdentityExclusion(p.plan);
          for (const file of changed) say(`updated ${tilde(file)} (backup: ${tilde(backups.get(file))})`);
        } catch (e) { warn(`could not edit your ssh config (${e.message})`); }
      }
    }
  }
  for (const t of targets) {
    for (const host of t.hosts) {
      const remaining = otherIdentityFiles({ ...t, hosts: [host] });
      if (remaining.length) warn(`${host} is still offered ${remaining.map((f) => tilde(f)).join(', ')} by other entries in your ssh config`);
    }
  }
}

/** The single key shared by hosts gojo has no provider rule for: ~/.ssh/id_<type>. */
async function ensureGenericKey(target, { profile, manifestSsh, explicit, tty }) {
  const policy = target.policy;
  if (hasSshKeyOfType(policy)) return;
  const file = `~/.ssh/${sshKeyFileName(policy)}`;
  const kind = kindOf(policy);
  const manual = `ssh-keygen -t ${policy.keyType}${policy.bits ? ` -b ${policy.bits}` : ''}`;
  if (!tty && explicit) fail(`--create-ssh-key needs a terminal: ssh-keygen asks for a passphrase there. Create the key with: ${manual}`);
  if (!tty || (!explicit && !(await askYes(`create a new ${kind} SSH key at ${file}?`, false)))) {
    // The access probe gives host-based hints; show the chosen policy if it
    // came from the profile instead.
    if (manifestSsh) note(`to create the ${kind} key for profile ${profile}, run: ${manual}`);
    return;
  }
  const r = generateSshKey({ policy, comment: `${os.userInfo().username}@${os.hostname()} gojo:${profile}` });
  if (r.status === 'no-keygen') fail('ssh-keygen not found. Install OpenSSH, then re-run.');
  if (r.status === 'failed') fail(`ssh-keygen failed: ${r.detail}`);
  if (r.status !== 'created') return;
  say(`created ${kind} SSH key for profile ${profile}: ${r.file}`);
  note('public key - register it with your Git host, then re-run:');
  process.stdout.write(`\n${r.publicKey}\n\n`);
}
