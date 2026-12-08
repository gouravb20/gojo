// ~/.ssh/config entries that make ssh offer each Git provider only its own key.
//
// gojo keeps one marked block per provider at the top of the file:
//
//   # >>> gojo ssh github >>>
//   Host github.com ssh.github.com
//     IdentityFile ~/.ssh/id_ed25519_github
//     IdentitiesOnly yes
//   Host *
//   # <<< gojo ssh github <<<
//
// The closing `Host *` ends the block's scope: a file that starts with global
// options (before any Host line) would otherwise have them swallowed by the
// last block. gojo never edits outside its markers, never rewrites a block that
// exists, and leaves a host alone when the user's own config already names a
// key for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinBlockLines } from '../ssh.mjs';

// ssh offers these when no IdentityFile is configured for a host.
const DEFAULT_IDENTITIES = new Set(['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk', 'id_xmss', 'id_dsa']);

export const sshConfigFile = (home = os.homedir()) => path.join(home, '.ssh', 'config');

/** A path under the home directory written as ~/..., for messages. */
export function tilde(file, home = os.homedir()) {
  const rel = path.relative(path.resolve(home), path.resolve(file));
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel.split(path.sep).join('/')}` : file;
}
const open = (id) => `# >>> gojo ssh ${id} >>>`;
const close = (id) => `# <<< gojo ssh ${id} <<<`;

/** `{ id -> key file name }` for every gojo block in the config text. */
export function parsePins(text) {
  const pins = new Map();
  const re = /^# >>> gojo ssh ([a-z-]+) >>>\r?\n([\s\S]*?)^# <<< gojo ssh \1 <<<[ \t]*$/gm;
  for (const m of String(text).matchAll(re)) {
    const file = /^\s*IdentityFile\s+(\S+)/m.exec(m[2])?.[1];
    if (file) pins.set(m[1], path.basename(file));
  }
  return pins;
}

/** The pins in ~/.ssh/config (empty when there is no file). */
export function gojoPins({ home = os.homedir() } = {}) {
  try { return parsePins(fs.readFileSync(sshConfigFile(home), 'utf8')); } catch { return new Map(); }
}

/**
 * The identity files ssh would offer `host` (from `ssh -G`, which resolves
 * Include, Match and patterns the way a real connection does). [] when there is
 * no ssh client, null when ssh cannot read the configuration.
 */
export function effectiveIdentityFiles(host, { run = spawnSync, home = os.homedir() } = {}) {
  const r = run('ssh', ['-G', host], { encoding: 'utf8', timeout: 5000 });
  if (r.error?.code === 'ENOENT') return [];
  if (r.error || r.status !== 0) return null;
  return String(r.stdout || '').split('\n')
    .map((line) => /^identityfile\s+(.+?)\s*$/i.exec(line)?.[1])
    .filter(Boolean)
    .map((file) => (file === '~' || file.startsWith('~/') ? path.join(home, file.slice(1)) : file));
}

/**
 * The key the user's own ssh config already gives `host`: '' when it offers
 * only the default identities, the file when it names another one, null when
 * ssh could not say.
 */
export function userPinnedIdentity(host, options = {}) {
  const files = effectiveIdentityFiles(host, options);
  if (!files) return null;
  const custom = files.find((f) => !(path.basename(path.dirname(f)) === '.ssh' && DEFAULT_IDENTITIES.has(path.basename(f))));
  return custom || '';
}

/** Identity files other than gojo's still offered to the target's host (other IdentityFile lines add up). */
export function otherIdentityFiles(target, options = {}) {
  const files = effectiveIdentityFiles(target.hosts[0], options) || [];
  return files.filter((f) => path.basename(f) !== target.name);
}

/**
 * Put one block per target at the top of ~/.ssh/config, skipping targets that
 * already have one. Follows a symlinked config to its real file (dotfile
 * managers), keeps its mode, writes through a temp file, and keeps the file as
 * it was in config.gojo-backup the first time it changes. Returns the targets
 * added.
 */
export function addPinBlocks(targets, { home = os.homedir() } = {}) {
  const link = sshConfigFile(home);
  let file = link;
  let current = '';
  let mode = 0o600;
  try {
    file = fs.realpathSync(link);
    current = fs.readFileSync(file, 'utf8');
    mode = fs.statSync(file).mode & 0o777;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const have = parsePins(current);
  const added = targets.filter((t) => !have.has(t.id));
  if (!added.length) return { file: link, added };
  const blocks = added.map((t) => [open(t.id), ...pinBlockLines(t.provider, t.name), 'Host *', close(t.id)].join('\n'));
  const next = `${blocks.join('\n')}\n${current ? `\n${current}` : ''}`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (current && !fs.existsSync(`${file}.gojo-backup`)) fs.writeFileSync(`${file}.gojo-backup`, current, { mode });
  const temp = `${file}.gojo-${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, next, { mode });
    fs.chmodSync(temp, mode);
    fs.renameSync(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
  return { file: link, added };
}
