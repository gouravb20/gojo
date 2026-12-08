import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
    match: (host) => host === 'github.com' || host === 'ssh.github.com',
    addKey: 'https://github.com/settings/ssh/new',
  },
  {
    id: 'azure-devops',
    label: 'Azure DevOps',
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

/** Public keys in ~/.ssh (id_*.pub only; private keys are never read), one per line. */
export function localPublicKeys({ home = os.homedir() } = {}) {
  try {
    return fs.readdirSync(path.join(home, '.ssh')).filter((n) => /^id_[A-Za-z0-9_]+\.pub$/.test(n)).sort()
      .map((n) => ({ file: n, key: fs.readFileSync(path.join(home, '.ssh', n), 'utf8').trim() })).filter((k) => k.key);
  } catch { return []; }
}

/** Human instructions for one failed probe. */
export function sshProblemText(remote, result) {
  const name = remote.provider ? `${remote.provider.label} (${remote.host})` : remote.host;
  const verify = `ssh -T ${result.target}${remote.port ? ` -p ${remote.port}` : ''}`;
  const where = remote.provider?.addKey || `your Git host's SSH keys page for ${remote.host}`;
  // Azure DevOps still wants RSA; every other host takes ed25519.
  const key = remote.provider?.id === 'azure-devops'
    ? { args: '-t rsa -b 4096', file: '~/.ssh/id_rsa.pub', note: 'Azure DevOps wants an ssh-rsa key' }
    : { args: '-t ed25519', file: '~/.ssh/id_ed25519.pub', note: 'ed25519 is the usual type' };
  if (result.status === 'no-ssh') {
    return `${name}: no ssh client found. Install OpenSSH (macOS/Linux: your package manager; Windows: Settings > Optional features > OpenSSH Client).`;
  }
  if (result.status === 'hostkey') {
    return result.detail === 'changed'
      ? `${name}: the host key changed since it was trusted. Check ~/.ssh/known_hosts, then run: ${verify}`
      : `${name}: host key not trusted yet. Run once and answer yes: ${verify}`;
  }
  if (result.status === 'no-key') {
    return [
      `${name}: no SSH key is set up on this machine.`,
      `    create one:  ssh-keygen ${key.args} -C "you@example.com"`,
      `    add the public key (${key.file}) at ${where}`,
      `    verify:      ${verify}`,
    ].join('\n');
  }
  return [
    `${name}: SSH key is not accepted.`,
    `    add your public key at ${where} (${key.note})`,
    `    if you use a separate key for this host, point ~/.ssh/config IdentityFile at it`,
    `    verify:      ${verify}`,
  ].join('\n');
}

/**
 * Key policy per profile. A fresh machine has not cloned the workspace yet, so
 * the profile's own gojo.json is unreadable at the moment a key is needed; the
 * engine therefore carries a small name -> policy table and lets a resolvable
 * profile manifest override it with an `ssh` block:
 *   { "ssh": { "keyType": "rsa", "bits": 4096 } }
 * RSA is the broadest choice: every Git host accepts it, while some Azure
 * DevOps organizations were slower to accept ed25519.
 */
export const PROFILE_SSH_DEFAULTS = {
  payoneer: { keyType: 'rsa', bits: 4096 },
};

/**
 * Key type each Git host expects, used when the profile names no policy of its
 * own. Azure DevOps still wants an ssh-rsa key; GitHub and the other hosts take
 * ed25519, so an unknown host gets ed25519 too. With several hosts one key must
 * serve all of them, and RSA is accepted everywhere.
 */
export const PROVIDER_SSH_DEFAULTS = {
  'azure-devops': { keyType: 'rsa', bits: 4096 },
  github: { keyType: 'ed25519' },
};

const KEY_FILES = { ed25519: 'id_ed25519', rsa: 'id_rsa' };

/**
 * Validate and normalise a policy: `{ keyType, bits? }`, or null when neither
 * the profile, the SSH hosts nor the manifest asks for one (gojo then only
 * explains how to create a key). The profile's own policy wins; without one,
 * the hosts decide (remotes are `sshHostsOf` rows). Throws on a bad value.
 */
export function sshKeyPolicy(profile, manifestSsh, remotes = []) {
  const byProfile = PROFILE_SSH_DEFAULTS[profile] || null;
  const byHost = byProfile || !remotes.length ? null
    : remotes.some((r) => PROVIDER_SSH_DEFAULTS[r.provider?.id]?.keyType === 'rsa')
      ? { keyType: 'rsa', bits: 4096 } : { keyType: 'ed25519' };
  if (!byProfile && !byHost && !manifestSsh) return null;
  const raw = { keyType: 'ed25519', ...(byProfile || {}), ...(byHost || {}), ...(manifestSsh || {}) };
  if (!Object.hasOwn(KEY_FILES, raw.keyType)) {
    throw new Error(`ssh.keyType must be one of ${Object.keys(KEY_FILES).join(', ')} (got ${JSON.stringify(raw.keyType)})`);
  }
  if (raw.keyType === 'ed25519') return { keyType: 'ed25519' };
  const bits = raw.bits ?? 4096;
  if (!Number.isInteger(bits) || bits < 3072 || bits > 16384) throw new Error('ssh.bits for rsa must be an integer from 3072 to 16384');
  return { keyType: 'rsa', bits };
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
 * Create ~/.ssh/id_<type> and return its public key. Never overwrites: if the
 * private or public file already exists it returns { status: 'exists' }.
 * interactive=true lets ssh-keygen ask for a passphrase on the terminal;
 * otherwise the key has none and the caller should say so.
 */
export function generateSshKey({ policy, comment, interactive = false, home = os.homedir(), run = spawnSync }) {
  const dir = path.join(home, '.ssh');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, KEY_FILES[policy.keyType]);
  if (fs.existsSync(file) || fs.existsSync(`${file}.pub`)) return { status: 'exists', file };
  const args = ['-q', '-t', policy.keyType, ...(policy.bits ? ['-b', String(policy.bits)] : []), '-C', comment, '-f', file];
  if (!interactive) args.push('-N', '');
  const r = run('ssh-keygen', args, interactive ? { stdio: 'inherit' } : { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') return { status: 'no-keygen', file };
  if (r.status !== 0) return { status: 'failed', file, detail: String(r.stderr || r.error?.message || '').trim() };
  return { status: 'created', file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim(), passphrase: interactive };
}
