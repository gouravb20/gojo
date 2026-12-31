// The names of workspaces being made right now. A clone enters the registry only
// at its end, so two runs could both find a name free and one would be left with
// a workspace that cannot be registered. A run claims its name before it fetches
// or writes anything; the claim ends with the process, however that ends.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, softly } from '../cli/output.mjs';
import { stateDir } from '../core/env.mjs';
import { pidAlive, readJson, withFileLock, writeJson } from '../core/files.mjs';
import { gojoSettingsFile } from '../core/settings.mjs';

const MAX_AGE_MS = 24 * 60 * 60 * 1000; // a process id is used again some day; no run takes this long

const claimsFile = () => path.join(stateDir(), 'workspace-names.json');

/** The claims of running processes: { <name>: { pid, host, at } }. */
function liveClaims() {
  const all = readJson(claimsFile(), {});
  return Object.fromEntries(Object.entries(all && typeof all === 'object' && !Array.isArray(all) ? all : {}).filter(([, claim]) =>
    claim?.host === os.hostname() && Number.isInteger(claim.pid) && Date.now() - claim.at < MAX_AGE_MS && pidAlive(claim.pid)));
}

const write = (claims) => {
  if (Object.keys(claims).length) writeJson(claimsFile(), claims, false);
  else fs.rmSync(claimsFile(), { force: true });
};

/**
 * Claim `name` for this process. `check` must refuse a name the registry has; it
 * runs under the registry lock, so nobody can register or claim in between.
 */
export function claimWorkspaceName(name, check, hint) {
  try {
    softly(() => withFileLock(gojoSettingsFile(), () => {
      check();
      const claims = liveClaims();
      const other = claims[name];
      if (other && other.pid !== process.pid) fail(`another gojo (process ${other.pid}) is making a workspace named '${name}' right now; ${hint}`);
      write({ ...claims, [name]: { pid: process.pid, host: os.hostname(), at: Date.now() } });
    }));
  } catch (e) { fail(e.message); }
  process.once('exit', () => {
    try {
      softly(() => withFileLock(gojoSettingsFile(), () => {
        const { [name]: mine, ...rest } = liveClaims();
        if (mine?.pid === process.pid) write(rest);
      }, { timeoutMs: 1000 }));
    } catch { /* a claim of a process that is gone counts for nothing */ }
  });
}
