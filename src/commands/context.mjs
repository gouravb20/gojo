// gojo context: the layers of context that apply here, their checks, and the
// generated list of repositories.
import fs from 'node:fs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { contextProblems } from '../context-check.mjs';
import { refreshReposFile, REPOS_FILE, reposFileState, walkContext } from '../context-files.mjs';
import { contextLayers, plainLine } from '../context-layers.mjs';
import { currentDirectory, workspaceLabel } from '../core/workspace.mjs';
import { contextSource } from '../docs-rules.mjs';
import { loadDomain } from '../domain/load.mjs';
import { rawDomain } from '../domain/store.mjs';
import { requireWorkspace } from '../services/status.mjs';
import { worktreeIdentity } from '../worktrees/identity.mjs';

// artifacts/ can be the link to the organization's folder; the check itself never follows a link.
const countFiles = (dir) => { try { return walkContext(fs.realpathSync(dir)).length; } catch { return 0; } };
const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

export function run(opts) {
  const ws = requireWorkspace(opts);
  const domain = loadDomain(ws);
  const sub = opts.positionals[0] || 'show';
  if (sub === 'check') return check(ws, domain, opts);
  if (sub === 'update') {
    const written = refreshReposFile(ws, { force: true });
    // A file people wrote stays, and refreshReposFile said so.
    if (!written && reposFileState(ws, rawDomain(ws)) === 'foreign') process.exitCode = 1;
    else if (!written) note(`${contextSource(domain)}/${REPOS_FILE} is up to date`);
    return undefined;
  }
  if (sub !== 'show') return fail(`unknown context subcommand: ${sub} (check|update)`);
  let here = null;
  try { here = worktreeIdentity(ws, domain, currentDirectory() || ws); } catch { /* outside every repository */ }
  const layers = contextLayers(ws, domain, here).map((l) => ({ ...l, files: countFiles(l.path) }));
  if (opts.json) { print({ workspace: ws, here: here?.agent || null, layers }); return undefined; }
  say(`context in ${workspaceLabel(ws)}${here ? ` at ${here.agent}` : ''}`);
  const width = Math.max(...layers.map((l) => l.layer.length));
  for (const l of layers) {
    note(`${l.layer.padEnd(width)}  ${l.path}  (${l.exists ? `${l.files} file${l.files === 1 ? '' : 's'}` : 'not there yet'})`);
    note(`${' '.repeat(width)}  ${l.about}`);
  }
  return undefined;
}

function check(ws, domain, opts) {
  const found = contextProblems(ws, domain);
  const folder = contextSource(domain);
  const errors = found.filter((p) => p.severity !== 'warning');
  const older = found.filter((p) => p.severity === 'warning');
  if (errors.length) process.exitCode = 1;
  if (opts.json) { print({ ok: errors.length === 0, folder, problems: found }); return; }
  for (const p of errors) warn(`${plainLine(p.path)}: ${plainLine(p.problem)}`);
  if (older.length) {
    const more = older.length > 3 ? ` and ${older.length - 3} more (--json lists them)` : '';
    warn(`${older.length} file${older.length === 1 ? ' that is' : 's that are'} not documentation, but tracked by Git already, may stay in ${folder}/: ${older.slice(0, 3).map((p) => plainLine(p.path)).join(', ')}${more}`);
  }
  if (errors.length) note(`${errors.length} problem${errors.length === 1 ? '' : 's'} in ${folder}/`);
  else note(`${folder}/ is fine${older.length ? ' otherwise' : ''}`);
}
