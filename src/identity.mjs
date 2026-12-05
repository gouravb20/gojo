import os from 'node:os';
import { UserError } from './errors.mjs';

/** gojo's portable OS names, also used as the second branch segment. */
export function platformName(platform = process.platform) {
  if (platform === 'darwin') return 'mac';
  if (platform === 'win32') return 'windows';
  if (platform === 'linux') return 'linux';
  throw new UserError(`unsupported operating system: ${platform}`);
}

export function branchSegment(value, label) {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(text) || text === '.' || text === '..' || text.startsWith('.') || text.endsWith('.') || text.endsWith('.lock')) {
    throw new UserError(`${label} must be one safe branch segment (letters, digits, dot, underscore or dash)`);
  }
  return text;
}

/** Turn DOMAIN\\alice / alice@example.com into one portable branch segment. */
export function normalizeUsername(value) {
  const raw = String(value || '').trim();
  const local = (raw.split(/[\\/]/).filter(Boolean).at(-1) || '').split('@')[0];
  const normalized = local.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return branchSegment(normalized, 'username');
}

export function currentUsername() {
  let detected = '';
  try { detected = os.userInfo().username; } catch { /* use environment below */ }
  return normalizeUsername(detected || process.env.USER || process.env.USERNAME || process.env.LOGNAME);
}

/**
 * Identity is machine-local; teamName is shared in domain.json. Passing
 * platform/username is only for deterministic tests and diagnostics.
 */
export function workspaceIdentity(domain, overrides = {}) {
  const username = normalizeUsername(overrides.username || currentUsername());
  const osName = platformName(overrides.platform || process.platform);
  const teamName = domain?.teamName ? branchSegment(domain.teamName, 'teamName') : null;
  return {
    username,
    os: osName,
    teamName,
    commonBranch: teamName,
    userBranch: teamName ? `${username}/${osName}` : null,
  };
}
