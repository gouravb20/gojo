// gojo autoupdate on|off|status: keep every followed workspace's main clones
// current from the operating system's own scheduler (launchd on macOS, a
// systemd user timer on Linux), so they are fresh even when no session is
// open. It runs `gojo autoupdate run`, which does the same fast-forward-only
// update as gojo repo update for each registered workspace that follows origin.
// Turning it on is a deliberate act of the user (the agent guard denies it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fail, note, warn } from '../cli/output.mjs';
import { HERE, stateDir } from '../core/env.mjs';
import { maskTextUrls } from '../core/git.mjs';
import { readGojoSettings } from '../core/settings.mjs';
import { workspaceEntries } from '../workspaces.mjs';
import { rawDomain } from '../domain/store.mjs';
import { whichOnPath } from '../agent.mjs';
import { updateOrganizationArtifacts } from '../org-artifacts.mjs';
import { clonedArtifacts } from '../org-artifacts-clone.mjs';
import { followedItems, followStatusLine, runFollowUpdate } from '../repo-follow.mjs';

export const LABEL = 'com.gojo.autoupdate';
export const DEFAULT_MINUTES = 30;
const MIN_MINUTES = 5;

const home = () => process.env.HOME || os.homedir();
const plistFile = () => path.join(home(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const unitDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), '.config'), 'systemd', 'user');
const serviceFile = () => path.join(unitDir(), 'gojo-autoupdate.service');
const timerFile = () => path.join(unitDir(), 'gojo-autoupdate.timer');

/** A stable node path: a same-file `node` on PATH (such as /opt/homebrew/bin/node) beats the versioned real path. */
function nodeCommand() {
  const real = (file) => { try { return fs.realpathSync.native(file); } catch { return null; } };
  const onPath = whichOnPath('node', process.env.PATH || '');
  return onPath && real(onPath) === real(process.execPath) ? onPath : process.execPath;
}

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const systemdQuote = (word) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `"${word.replace(/(["\\])/g, '\\$1').replace(/%/g, '%%')}"`);

export function plistText({ node, script, minutes, log }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>${xml(script)}</string>
    <string>autoupdate</string>
    <string>run</string>
  </array>
  <key>StartInterval</key><integer>${minutes * 60}</integer>
  <key>RunAtLoad</key><false/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

export function serviceText({ node, script }) {
  return `[Unit]
Description=gojo: keep main clones current (fast-forward only)

[Service]
Type=oneshot
ExecStart=${systemdQuote(node)} ${systemdQuote(script)} autoupdate run
Nice=10
`;
}

export function timerText({ minutes }) {
  return `[Unit]
Description=gojo: keep main clones current

[Timer]
OnBootSec=5min
OnUnitActiveSec=${minutes}min
Persistent=true

[Install]
WantedBy=timers.target
`;
}

const sh = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' });
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : 0);

function installed() {
  if (process.platform === 'darwin') return fs.existsSync(plistFile());
  if (process.platform === 'linux') return fs.existsSync(timerFile());
  return false;
}

function enable(minutes) {
  const script = path.join(HERE, 'gojo.mjs');
  const node = nodeCommand();
  if (process.platform === 'darwin') {
    const log = path.join(stateDir(), 'autoupdate.log');
    fs.mkdirSync(path.dirname(plistFile()), { recursive: true });
    fs.writeFileSync(plistFile(), plistText({ node, script, minutes, log }));
    sh('launchctl', ['bootout', `gui/${uid()}`, plistFile()]); // replace a previous registration quietly
    const r = sh('launchctl', ['bootstrap', `gui/${uid()}`, plistFile()]);
    if (r.status !== 0) fail(`launchctl could not load ${plistFile()}: ${(r.stderr || r.stdout || '').trim() || `exit ${r.status}`}`);
    return plistFile();
  }
  if (process.platform === 'linux') {
    fs.mkdirSync(unitDir(), { recursive: true });
    fs.writeFileSync(serviceFile(), serviceText({ node, script }));
    fs.writeFileSync(timerFile(), timerText({ minutes }));
    for (const args of [['--user', 'daemon-reload'], ['--user', 'enable', '--now', 'gojo-autoupdate.timer']]) {
      const r = sh('systemctl', args);
      if (r.status !== 0) fail(`systemctl ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim() || `exit ${r.status}`}`);
    }
    return timerFile();
  }
  return fail('gojo autoupdate supports macOS (launchd) and Linux (systemd user timers); on this system use the session-start refresh (GOJO_AUTO_UPDATE_MINUTES)');
}

function disable() {
  if (process.platform === 'darwin') {
    if (fs.existsSync(plistFile())) sh('launchctl', ['bootout', `gui/${uid()}`, plistFile()]);
    fs.rmSync(plistFile(), { force: true });
  } else if (process.platform === 'linux') {
    if (fs.existsSync(timerFile())) sh('systemctl', ['--user', 'disable', '--now', 'gojo-autoupdate.timer']);
    fs.rmSync(timerFile(), { force: true });
    fs.rmSync(serviceFile(), { force: true });
    sh('systemctl', ['--user', 'daemon-reload']);
  }
}

/**
 * Update quietly: the main clones of each workspace that follows origin, and
 * each organization's artifacts clone once. All registered workspaces, or `only`
 * one (the refresh a session start runs in the background).
 */
async function runAll(only = null) {
  const source = process.env.GOJO_FOLLOW_SOURCE || 'scheduled';
  const clones = new Set();
  for (const ws of only ? [only] : workspaceEntries(readGojoSettings()).map((entry) => entry.path)) {
    try {
      const domain = rawDomain(ws);
      if (domain && followedItems(domain).length) await runFollowUpdate(ws, domain, { source, mask: maskTextUrls });
    } catch { /* one workspace never stops the rest */ }
    const clone = clonedArtifacts(ws)?.clone;
    if (!clone || clones.has(clone)) continue;
    clones.add(clone);
    await updateOrganizationArtifacts(ws); // never throws
  }
}

export async function run(opts) {
  const sub = opts.positionals[0] || 'status';
  if (!['on', 'off', 'status', 'run'].includes(sub)) fail('usage: gojo autoupdate on [--minutes N] | off | status');
  if (opts.minutes !== undefined && sub !== 'on') fail('--minutes is only valid with gojo autoupdate on');
  if (sub === 'run') { await runAll(opts.workspacePath); return; }
  if (sub === 'on') {
    const minutes = opts.minutes === undefined ? DEFAULT_MINUTES : Number(opts.minutes);
    if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > 1440) fail(`--minutes must be a whole number from ${MIN_MINUTES} to 1440`);
    const where = enable(minutes);
    note(`autoupdate on: every ${minutes} minutes gojo fast-forwards the main clones of each workspace that follows origin (${where})`);
    note('it never touches a dirty, diverged, wrong-branch or busy clone; gojo autoupdate off removes it');
    return;
  }
  if (sub === 'off') {
    const was = installed();
    disable();
    note(was ? 'autoupdate off: the scheduled job was removed' : 'autoupdate was not on');
    return;
  }
  note(installed() ? `autoupdate: on (${process.platform === 'darwin' ? plistFile() : timerFile()})` : 'autoupdate: off (a session start still refreshes at most every 30 minutes; GOJO_AUTO_UPDATE_MINUTES=0 turns that off)');
  for (const entry of workspaceEntries(readGojoSettings())) {
    try {
      const domain = rawDomain(entry.path);
      const line = domain ? followStatusLine(entry.path, domain) : null;
      if (line) note(`${entry.name}: ${line}`);
    } catch { /* an unreadable workspace is reported by doctor */ }
  }
  if (!installed() && process.platform !== 'darwin' && process.platform !== 'linux') warn('scheduled updates are not available on this system');
}
