// Where gojo clone keeps a workspace until its own files say where it belongs:
// the organization is known only after the clone. Each run has a private folder
// <gojo home>/.incoming/<name>-<random>/ and removes that one folder, nothing
// else, however the run ends before the workspace is moved into place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fail, say, sleep } from '../cli/output.mjs';
import { posixPath, winNative } from '../core/env.mjs';
import { assertGitSource, gitRefProblem, maskTextUrls } from '../core/git.mjs';
import { incomingRoot } from '../core/home.mjs';
import { branchSegment } from '../identity.mjs';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
let running = null; // the git clone in progress, so that a signal can stop it before its folder goes

/** Start a private folder. `ws` is where the workspace is cloned; it does not exist yet. */
export function openIncoming(name) {
  const root = incomingRoot();
  let dir = '';
  for (let attempt = 1; !dir; attempt += 1) {
    fs.mkdirSync(root, { recursive: true });
    // Another clone that just finished may remove the empty root in between.
    try { dir = fs.mkdtempSync(path.join(root, `${name}-`)); } catch (e) { if (e.code !== 'ENOENT' || attempt === 10) throw e; }
  }
  const close = () => {
    process.removeListener('exit', close);
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* the run is over; a leftover folder harms nothing */ }
    try { fs.rmdirSync(root); } catch { /* another clone is using it */ }
  };
  // process.exit skips finally blocks (fail() uses it), so the exit event cleans up.
  const onSignal = (signal) => {
    const quit = () => process.exit(128 + os.constants.signals[signal]);
    if (!running) { quit(); return; }
    running.once('close', quit);
    running.kill('SIGTERM');
    setTimeout(quit, 5000);
  };
  process.on('exit', close);
  for (const signal of SIGNALS) process.on(signal, onSignal);
  // The inner folder, because mkdtemp makes the outer one private (0700) and
  // the workspace keeps the permissions it is created with.
  return { ws: posixPath(path.join(dir, name)), close };
}

/** On Windows a virus scanner can hold a new file for a moment: try again for two seconds. */
function rename(from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try { fs.renameSync(from, to); return; } catch (e) {
      if (!winNative || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || fs.existsSync(to) || attempt === 20) throw e;
      sleep(100);
    }
  }
}

/** Move the finished clone to `dest`, which must be missing or empty. Nothing is ever replaced. */
export async function moveIntoPlace(incoming, dest) {
  // A signal that came while Git ran synchronously is handled here, before the move.
  await new Promise((resolve) => { setImmediate(resolve); });
  const made = fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.rmdirSync(dest); } catch { /* missing, or not empty: the rename decides */ }
  try { rename(incoming.ws, dest); } catch (e) {
    if (made) { try { fs.rmdirSync(path.dirname(dest)); } catch { /* somebody uses it by now */ } }
    if (e.code === 'EXDEV') fail(`${path.dirname(dest)} is on another disk than the gojo home; pass the directory: gojo clone <git-url> ${dest}`);
    fail(fs.existsSync(dest) ? `${dest} already exists; another gojo clone may have made it` : `could not move the clone to ${dest}: ${e.message}`);
  }
  incoming.close();
}

/**
 * Clone the workspace repository into `ws`, files only: no submodule is fetched
 * and nothing from the repository runs. The team branch is the only one fetched:
 * the workspace is shared through <team>, and everything else comes from it locally.
 */
export async function cloneWorkspaceRepository(repo, ws, opts) {
  const branch = opts.branch || (opts.team ? branchSegment(opts.team, 'teamName') : '');
  if (opts.branch) {
    const problem = gitRefProblem(opts.branch);
    if (problem) fail(`--branch ${problem}`);
  }
  assertGitSource(repo, 'workspace repository');
  fs.mkdirSync(path.dirname(ws), { recursive: true });
  say(`cloning workspace ${repo}${branch ? ` (branch ${branch} only)` : ''}`);
  const args = ['clone', ...(branch ? ['--branch', branch, '--single-branch'] : []), '--', repo, ws];
  const result = await new Promise((resolve) => {
    let stderr = '';
    running = spawn('git', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    running.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    running.on('error', (error) => resolve({ status: null, stderr: error.message }));
    running.on('close', (status) => resolve({ status, stderr }));
  });
  running = null;
  if (result.status !== 0) fail(`workspace clone failed: ${maskTextUrls(result.stderr.trim().slice(-500))}`);
}
