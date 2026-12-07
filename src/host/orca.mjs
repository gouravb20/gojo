import path from 'node:path';
import { cfg, hasCmd, stateDir } from '../core/env.mjs';
import { spawnSync } from 'node:child_process';
import { fail, note, say } from '../cli/output.mjs';
import fs from 'node:fs';
export const orcaPidFile = () => path.join(stateDir(), 'orca-serve.pid');

export const orcaLogFile = () => path.join(stateDir(), 'orca-serve.log');

export const hasBrew = () => process.platform === 'darwin' && !spawnSync('brew', ['--version'], { stdio: 'ignore' }).error;

export const orcaCli = () => (hasCmd('orca') ? 'orca' : null);

export const orcaVersion = () => cfg('ORCA_VERSION', '1.4.284');

export function installHerdr() {
  if (hasCmd('herdr')) { note('herdr: already installed'); return; }
  if (!hasBrew()) fail('herdr: install it manually (macOS: brew install herdr; other platforms: https://herdr.dev)');
  say('installing herdr (Homebrew)');
  if (spawnSync('brew', ['install', 'herdr'], { stdio: 'inherit' }).status !== 0) fail('brew install herdr failed');
}

export function installOrca() {
  if (orcaCli()) { note('orca: already installed'); return; }
  if (!hasBrew()) {
    fail('orca: install it from https://github.com/stablyai/orca/releases/latest ' +
      '(macOS Apple Silicon: orca-macos-arm64.dmg), then re-run. `orca serve` ships with the app.');
  }
  // `orca serve` ships with the desktop app; building the monorepo from source
  // is the contributor path, not a supported way to get a server.
  say('installing Orca (Homebrew cask stablyai/orca/orca)');
  if (spawnSync('brew', ['install', '--cask', 'stablyai/orca/orca'], { stdio: 'inherit' }).status !== 0) {
    fail('brew install failed; alternative: https://github.com/stablyai/orca/releases/latest/download/orca-macos-arm64.dmg');
  }
}

export function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    if (!pid) return null;
    process.kill(pid, 0);
    return pid;
  } catch { return null; }
}
