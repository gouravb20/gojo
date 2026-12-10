import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { note, say, warn } from './cli/output.mjs';

/**
 * SSH preflight for Git remotes. gojo clones over SSH, so a missing or
 * unregistered key otherwise surfaces as an opaque `git clone` failure halfway
 * through a sync. The checks here never change anything: they run `ssh -T` in
 * BatchMode (no prompts, no known_hosts edits) and explain what to install.
 */

const PROVIDERS = [
  {
    id: 'github',
    label: 'GitHub',
    hosts: ['github.com', 'ssh.github.com'],
    match: (host) => host === 'github.com' || host === 'ssh.github.com',
    addKey: 'https://github.com/settings/ssh/new',
  },
  {
    id: 'azure-devops',
    label: 'Azure DevOps',
    hosts: ['ssh.dev.azure.com', 'vs-ssh.visualstudio.com'],
    match: (host) => host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com',
    addKey: 'https://dev.azure.com/<your-organization>/_usersSettings/keys (User settings > SSH public keys)',
  },
];

/** `{ host, user, port }` for an SSH Git remote, or null for https/file/local paths. */
export function sshRemote(value) {
  const raw = String(value || '').trim();
  const url = /^ssh:\/\/(?:([^@/]+)@)?(\[[^\]]+\]|[^/:]+)(?::(\d+))?\//i.exec(raw);
  if (url) return { user: url[1] || '', host: url[2].toLowerCase(), port: url[3] || '' };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) return null;
  const scp = /^(?:([A-Za-z0-9._~-]+)@)?([A-Za-z0-9][A-Za-z0-9.-]*):(?!\/\/)(.+)$/.exec(raw);
  // A single letter before ':' is a Windows drive (C:\repo), not a host.
  if (scp && scp[2].length > 1) return { user: scp[1] || '', host: scp[2].toLowerCase(), port: '' };
  return null;
}

/** The distinct SSH hosts used by a list of remote URLs, with their provider (if known). */
export function sshHostsOf(urls) {
  const hosts = new Map();
  for (const url of urls) {
    const remote = sshRemote(url);
    if (!remote) continue;
    const key = `${remote.user}@${remote.host}:${remote.port}`;
    if (hosts.has(key)) continue;
    const provider = PROVIDERS.find((p) => p.match(remote.host)) || null;
    hosts.set(key, { ...remote, provider });
  }
  return [...hosts.values()];
}

/** True when this machine has any SSH key to offer: key files in ~/.ssh or agent identities. */
export function hasLocalSshKey({ home = os.homedir(), run = spawnSync } = {}) {
  try {
    const names = fs.readdirSync(path.join(home, '.ssh'));
    if (names.some((n) => /^id_[A-Za-z0-9_]+$/.test(n))) return true;
  } catch { /* no ~/.ssh */ }
  const agent = run('ssh-add', ['-l'], { encoding: 'utf8', timeout: 5000 });
  return !agent.error && agent.status === 0;
}

/**
 * Probe one host. status is one of:
 *   ok        authenticated
 *   no-ssh    no ssh client installed
 *   no-key    no SSH key exists on this machine
 *   denied    keys exist but the host did not accept any of them
 *   hostkey   the host is not in known_hosts yet
 *   network   could not reach the host (not a key problem; treated as a warning)
 */
export function probeSshHost(remote, { run = spawnSync, keys = hasLocalSshKey } = {}) {
  const target = `${remote.user || 'git'}@${remote.host}`;
  const args = ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
  if (remote.port) args.push('-p', remote.port);
  args.push(target);
  const r = run('ssh', args, { encoding: 'utf8', timeout: 25000 });
  if (r.error?.code === 'ENOENT') return { status: 'no-ssh', target };
  const text = `${r.stderr || ''}\n${r.stdout || ''}`;
  // ssh exits 255 for its own failures. Any other status means the host
  // answered after authenticating (GitHub and Azure DevOps both exit 1 because
  // they refuse to open a shell).
  if (r.status !== 255 && !r.error) return { status: 'ok', target };
  // Azure DevOps authenticates, then fails the shell request and exits 255: that
  // is a successful login, not a network error.
  if (/shell request failed on channel/i.test(text)) return { status: 'ok', target };
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return { status: 'hostkey', target, detail: /CHANGED/i.test(text) ? 'changed' : 'unknown' };
  }
  if (/Permission denied|no mutual signature|Too many authentication failures/i.test(text)) {
    return { status: keys() ? 'denied' : 'no-key', target };
  }
  return { status: 'network', target, detail: text.trim().split('\n').filter(Boolean).pop() || r.error?.message || '' };
}

/**
 * Public keys in ~/.ssh (id_*.pub only; private keys are never read). `names`
 * limits it to those key files (without .pub).
 */
export function localPublicKeys({ home = os.homedir(), names } = {}) {
  try {
    return fs.readdirSync(path.join(home, '.ssh')).filter((n) => /^id_[A-Za-z0-9_]+\.pub$/.test(n)
      && (!names || names.includes(n.slice(0, -4)))).sort()
      .map((n) => ({ file: n, key: fs.readFileSync(path.join(home, '.ssh', n), 'utf8').trim() })).filter((k) => k.key);
  } catch { return []; }
}

/** The `Host` entry that makes ssh offer only one key to a provider's hosts. */
export function pinBlockLines(provider, keyName) {
  return [`Host ${provider.hosts.join(' ')}`, `  IdentityFile ~/.ssh/${keyName}`, '  IdentitiesOnly yes'];
}

/**
 * Human instructions for one failed probe. For a known provider `keyState` is
 * `{ name, exists, pinned }` for the key gojo keeps for that provider: whether
 * the file is there and whether ~/.ssh/config offers it to the provider's hosts.
 */
export function sshProblemText(remote, result, keyState = null) {
  const name = remote.provider ? `${remote.provider.label} (${remote.host})` : remote.host;
  const verify = `ssh -T ${result.target}${remote.port ? ` -p ${remote.port}` : ''}`;
  const where = remote.provider?.addKey || `your Git host's SSH keys page for ${remote.host}`;
  // Azure DevOps still wants RSA; every other host takes ed25519.
  const own = remote.provider ? keyState : null;
  const key = remote.provider?.id === 'azure-devops'
    ? { args: `-t rsa -b 4096${own ? ` -f ~/.ssh/${own.name}` : ''}`, file: own ? `~/.ssh/${own.name}.pub` : '~/.ssh/id_rsa.pub', note: 'Azure DevOps wants an ssh-rsa key' }
    : { args: `-t ed25519${own ? ` -f ~/.ssh/${own.name}` : ''}`, file: own ? `~/.ssh/${own.name}.pub` : '~/.ssh/id_ed25519.pub', note: 'ed25519 is the usual type' };
  const pin = own ? pinBlockLines(remote.provider, own.name).map((line) => `        ${line}`) : [];
  if (result.status === 'no-ssh') {
    return `${name}: no ssh client found. Install OpenSSH (macOS/Linux: your package manager; Windows: Settings > Optional features > OpenSSH Client).`;
  }
  if (result.status === 'hostkey') {
    return result.detail === 'changed'
      ? `${name}: the host key changed since it was trusted. Check ~/.ssh/known_hosts, then run: ${verify}`
      : `${name}: host key not trusted yet. Run once and answer yes: ${verify}`;
  }
  if (own?.exists && !own.pinned) {
    return [
      `${name}: ${key.file.replace(/\.pub$/, '')} exists, but ssh is not told to offer it to ${remote.host}.`,
      '    gojo setup --create-ssh-key adds it to ~/.ssh/config, or add by hand:',
      ...pin,
      `    register the public key (${key.file}) at ${where} if you have not`,
      `    verify:      ${verify}`,
    ].join('\n');
  }
  if (result.status === 'no-key') {
    return [
      `${name}: no SSH key is set up on this machine.`,
      `    create one:  ssh-keygen ${key.args} -C "you@example.com"`,
      `    add the public key (${key.file}) at ${where}`,
      ...(own ? ['    then offer only that key to this host (gojo setup --create-ssh-key does both), in ~/.ssh/config:', ...pin] : []),
      `    verify:      ${verify}`,
    ].join('\n');
  }
  return [
    `${name}: SSH key is not accepted.`,
    `    add your public key${own?.exists ? ` (${key.file})` : ''} at ${where} (${key.note})`,
    ...(own?.exists ? [`    if the key has a passphrase, load it once so this check can use it: ssh-add ${key.file.replace(/\.pub$/, '')}`]
      : ['    if you use a separate key for this host, point ~/.ssh/config IdentityFile at it']),
    `    verify:      ${verify}`,
  ].join('\n');
}

/**
 * Key type each Git host expects, used when the environment names no policy of
 * its own. Azure DevOps still wants an ssh-rsa key; GitHub and the other hosts
 * take ed25519, so an unknown host gets ed25519 too. With several hosts one key
 * must serve all of them, and RSA is accepted everywhere.
 *
 * An environment may override this with an `ssh` block in its gojo.json:
 *   { "ssh": { "keyType": "rsa", "bits": 4096 } }
 */
export const PROVIDER_SSH_DEFAULTS = {
  'azure-devops': { keyType: 'rsa', bits: 4096 },
  github: { keyType: 'ed25519' },
};

const KEY_FILES = { ed25519: 'id_ed25519', rsa: 'id_rsa' };

/** The file name (~/.ssh/<name>) a policy's key uses. */
export function sshKeyFileName(policy) {
  return KEY_FILES[policy.keyType];
}

/**
 * Validate and normalise a policy: `{ keyType, bits? }`, or null when neither
 * the environment's manifest nor the SSH hosts ask for one (gojo then only
 * explains how to create a key). Without a manifest `ssh` block the hosts
 * decide (remotes are `sshHostsOf` rows). Throws on a bad value.
 */
export function sshKeyPolicy(manifestSsh, remotes = []) {
  const byHost = !remotes.length ? null
    : remotes.some((r) => PROVIDER_SSH_DEFAULTS[r.provider?.id]?.keyType === 'rsa')
      ? { keyType: 'rsa', bits: 4096 } : { keyType: 'ed25519' };
  if (!byHost && !manifestSsh) return null;
  const raw = { keyType: 'ed25519', ...(byHost || {}), ...(manifestSsh || {}) };
  if (!Object.hasOwn(KEY_FILES, raw.keyType)) {
    throw new Error(`ssh.keyType must be one of ${Object.keys(KEY_FILES).join(', ')} (got ${JSON.stringify(raw.keyType)})`);
  }
  if (raw.keyType === 'ed25519') return { keyType: 'ed25519' };
  const bits = raw.bits ?? 4096;
  if (!Number.isInteger(bits) || bits < 3072 || bits > 16384) throw new Error('ssh.bits for rsa must be an integer from 3072 to 16384');
  return { keyType: 'rsa', bits };
}

/**
 * GitHub and Azure DevOps register keys separately and want different key
 * types, so each gets a key of its own, named for the provider:
 *   id_ed25519_github, id_rsa_azure_devops
 * ~/.ssh/config then offers each host only its key (see ssh/config.mjs).
 */
const PROVIDER_KEY_SLUG = { github: 'github', 'azure-devops': 'azure_devops' };

/** The file name (~/.ssh/<name>) of a provider's key of this type. */
export function providerKeyName(providerId, keyType) {
  return `id_${keyType}_${PROVIDER_KEY_SLUG[providerId]}`;
}

/** True when ~/.ssh/<name> (private or public half) exists. */
export function sshKeyExists(name, { home = os.homedir() } = {}) {
  const file = path.join(home, '.ssh', name);
  return fs.existsSync(file) || fs.existsSync(`${file}.pub`);
}

/** The name of this provider's key if one exists in ~/.ssh (any supported type), else null. */
export function existingProviderKey(provider, opts = {}) {
  return Object.keys(KEY_FILES).map((type) => providerKeyName(provider.id, type)).find((n) => sshKeyExists(n, opts)) || null;
}

/**
 * The keys an environment's remotes need: one per known provider, named for it
 * and pinned in ~/.ssh/config, plus (for other hosts, or when the environment
 * asks for a key without naming a host) the single generic key
 * ~/.ssh/id_<type>. Each is { id, label, provider, hosts, policy, name, pin }.
 */
export function sshKeyTargets(manifestSsh, remotes = []) {
  const targets = [];
  for (const provider of PROVIDERS) {
    const mine = remotes.filter((r) => r.provider?.id === provider.id);
    if (!mine.length) continue;
    const policy = sshKeyPolicy(manifestSsh, [mine[0]]);
    targets.push({ id: provider.id, label: provider.label, provider, hosts: provider.hosts, policy, name: providerKeyName(provider.id, policy.keyType), pin: true });
  }
  const others = remotes.filter((r) => !r.provider);
  const generic = others.length || (!remotes.length && manifestSsh) ? sshKeyPolicy(manifestSsh, others) : null;
  if (generic) targets.push({ id: 'generic', label: 'your Git hosts', provider: null, hosts: others.map((r) => r.host), policy: generic, name: KEY_FILES[generic.keyType], pin: false });
  return targets;
}

/**
 * True when ~/.ssh already holds a key of this policy's type. Other key types
 * do not count: a GitHub ed25519 key does not open an Azure DevOps remote, so
 * the missing RSA key is still created next to it (never overwriting).
 */
export function hasSshKeyOfType(policy, { home = os.homedir() } = {}) {
  const file = path.join(home, '.ssh', KEY_FILES[policy.keyType]);
  return fs.existsSync(file) || fs.existsSync(`${file}.pub`);
}

/**
 * Create ~/.ssh/<name> (default id_<type>) and return its public key. Never overwrites: if the
 * private or public file already exists it returns { status: 'exists' }.
 * ssh-keygen runs on the terminal so the user can set a passphrase; it is never
 * given an empty one on the command line. The caller decides whether a key may
 * be created at all (a terminal and an explicit yes, or --create-ssh-key), and
 * must not call this when no terminal is attached.
 */
export function generateSshKey({ policy, comment, name, home = os.homedir(), run = spawnSync }) {
  const dir = path.join(home, '.ssh');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name || KEY_FILES[policy.keyType]);
  if (fs.existsSync(file) || fs.existsSync(`${file}.pub`)) return { status: 'exists', file };
  const args = ['-q', '-t', policy.keyType, ...(policy.bits ? ['-b', String(policy.bits)] : []), '-C', comment, '-f', file];
  const r = run('ssh-keygen', args, { stdio: 'inherit' });
  if (r.error?.code === 'ENOENT') return { status: 'no-keygen', file };
  if (r.status !== 0) return { status: 'failed', file, detail: String(r.stderr || r.error?.message || '').trim() };
  return { status: 'created', file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim() };
}

/**
 * Host keys in ~/.ssh/known_hosts, without editing anything.
 * `target` is `{ host, port }`; a non-default port is written as [host]:port,
 * the form ssh itself uses.
 */
export function knownHostTarget(host, port) {
  return port && Number(port) !== 22 ? `[${host}]:${port}` : host;
}

/**
 * `SHA256:...` for one known_hosts line, via ssh-keygen on a temporary file
 * (it takes a file, not stdin). Falls back to the key blob's type when
 * ssh-keygen is unavailable.
 */
export function hostKeyFingerprint(line, run = spawnSync) {
  const tmp = path.join(os.tmpdir(), `gojo-hostkey-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    fs.writeFileSync(tmp, `${line}\n`, { mode: 0o600 });
    const f = run('ssh-keygen', ['-lf', tmp], { encoding: 'utf8' });
    const text = !f.error && f.status === 0 ? (f.stdout || '').trim() : '';
    const match = /SHA256:[A-Za-z0-9+/=]+/.exec(text);
    return match ? match[0] : 'SHA256 unavailable';
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function hostKeyKnown(host, port, { run = spawnSync, home = os.homedir() } = {}) {
  const r = run('ssh-keygen', ['-F', knownHostTarget(host, port)], { encoding: 'utf8' });
  return !r.error && r.status === 0;
}

/**
 * Add the missing host keys of the given hosts to ~/.ssh/known_hosts.
 *
 * Trust-on-first-use is a decision for the user: every key is shown with its
 * SHA256 fingerprint, and nothing is written without an explicit yes on a
 * terminal or `--accept-host-keys`. A host that is already in known_hosts is
 * left alone, so a changed key stays the alarm ssh means it to be. Never
 * overwrites: only appends.
 *
 * Returns { added, known, skipped, unreachable }.
 */
export async function acceptHostKeys(targets, opts = {}) {
  const { run = spawnSync, home = os.homedir(), explicit = false, ask = null } = opts;
  const result = { added: [], known: [], skipped: [], unreachable: [] };
  const unique = [];
  for (const t of targets) {
    if (t?.host && !unique.some((u) => u.host === t.host && String(u.port || 22) === String(t.port || 22))) unique.push(t);
  }
  if (!unique.length) return result;
  const unknown = unique.filter((t) => {
    if (hostKeyKnown(t.host, t.port, { run, home })) { result.known.push(t); return false; }
    return true;
  });
  if (!unknown.length) return result;
  const tty = !!(process.stdin.isTTY && process.stdout.isTTY);
  if (!explicit && !tty) {
    for (const t of unknown) {
      result.skipped.push(t);
      warn(`${t.host}: host key not in ~/.ssh/known_hosts yet; add it with gojo setup --accept-host-keys, or once by hand: ssh -T git@${t.host}`);
    }
    return result;
  }
  // Scan first, show every fingerprint, then decide: one prompt for the batch.
  const scanned = [];
  for (const t of unknown) {
    const args = ['-T', '5', ...(t.port ? ['-p', String(t.port)] : []), t.host];
    const r = run('ssh-keyscan', args, { encoding: 'utf8', timeout: 20000 });
    const lines = !r.error && r.status === 0 ? (r.stdout || '').split('\n').filter((l) => l && !l.startsWith('#')) : [];
    if (!lines.length) { result.unreachable.push(t); warn(`${t.host}: could not fetch its host key (${r.error?.code === 'ENOENT' ? 'ssh-keyscan not found' : (r.stderr || '').trim().split('\n').pop() || 'no answer'})`); continue; }
    scanned.push({ target: t, lines });
  }
  if (!scanned.length) return result;
  note('host keys to trust (compare the fingerprint with the host published one):');
  for (const { target, lines } of scanned) {
    for (const line of lines) {
      note(`  ${target.host}: ${hostKeyFingerprint(line, run)} (${line.split(' ')[1] || 'unknown type'})`);
    }
  }
  if (!explicit && !(await ask(`add these host keys to ~/.ssh/known_hosts?`, false))) {
    for (const { target } of scanned) result.skipped.push(target);
    note(`to do it yourself, run once and answer yes: ${scanned.map(({ target }) => `ssh -T git@${target.host}`).join(', ')}`);
    return result;
  }
  const dir = path.join(home, '.ssh');
  const file = path.join(dir, 'known_hosts');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const have = new Set(existing.split('\n').map((l) => l.trim()).filter(Boolean));
    const fresh = [];
    for (const { target, lines } of scanned) for (const line of lines) if (!have.has(line.trim())) fresh.push(line.trim());
    if (fresh.length) {
      fs.appendFileSync(file, `${existing && !existing.endsWith('\n') ? '\n' : ''}${fresh.join('\n')}\n`, { mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch { /* a shared known_hosts may be read-only */ }
    }
    for (const { target } of scanned) result.added.push(target);
    say(`added ${scanned.map(({ target }) => target.host).join(', ')} to ${path.join('~', '.ssh', 'known_hosts')}`);
  } catch (e) {
    warn(`could not write ~/.ssh/known_hosts: ${e.message}`);
    for (const { target } of scanned) result.skipped.push(target);
  }
  return result;
}
