// gojo context: the layers of context that apply here, their checks, and the
// generated list of repositories.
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
  const layers = contextLayers(ws, domain, here).map((l) => ({ ...l, files: walkContext(l.path).length }));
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
  const problems = contextProblems(ws, domain);
  if (problems.length) process.exitCode = 1;
  if (opts.json) { print({ ok: problems.length === 0, folder: contextSource(domain), problems }); return; }
  for (const p of problems) warn(`${plainLine(p.path)}: ${plainLine(p.problem)}`);
  if (problems.length) note(`${problems.length} problem${problems.length === 1 ? '' : 's'} in ${contextSource(domain)}/`);
  else note(`${contextSource(domain)}/ is fine`);
}
