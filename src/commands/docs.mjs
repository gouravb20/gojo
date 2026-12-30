// gojo docs: shared docs about repositories, written in a worktree of the
// workspace repository and sent as one pull request.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fail, note, say } from '../cli/output.mjs';
import { maskDeepUrls } from '../core/git.mjs';
import { findOnPath } from '../core/tools.mjs';
import { loadDomain } from '../domain/load.mjs';
import { openDocsView } from '../services/docs-view.mjs';
import { requireWorkspace } from '../services/status.mjs';
import { chooseSession, homeOf, openDocsSession, openSessionRecords, printSession, sessionLaunch, sessionRefs, sessionWorktree } from '../tasks/docs-session.mjs';
import { finishDocsSession } from '../tasks/finish-docs-session.mjs';
import { taskLifecycle } from '../tasks/lifecycle.mjs';
import { TASK_ID_RE, taskSlug } from '../tasks/record.mjs';
import { resolveRef } from '../tasks/refs.mjs';

const USAGE = 'usage: gojo docs <group/repo>[,...] [--name NAME] [--scratch] [--no-open] | gojo docs list | finish | view (see gojo docs --help)';

/** Run Claude in the foreground; its exit status becomes gojo's. */
function openClaude({ cwd, docsDir, dirs }) {
  const env = { ...process.env };
  delete env.GOJO_DOCS_DIR; // one inherited from another session would name the wrong folder
  if (docsDir) env.GOJO_DOCS_DIR = docsDir;
  const windows = process.platform === 'win32';
  const args = dirs.flatMap((dir) => ['--add-dir', windows ? `"${dir}"` : dir]);
  return new Promise((resolve, reject) => {
    // Ctrl-C belongs to Claude while it runs; gojo waits for it to end.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    const child = spawn('claude', args, { cwd, env, stdio: 'inherit', shell: windows });
    child.on('error', (e) => { process.off('SIGINT', ignore); reject(e); });
    child.on('close', (code) => { process.off('SIGINT', ignore); resolve(code ?? 1); });
  });
}

async function start(opts, ws, refs) {
  if (opts.apply || opts.cleanup || opts.exclude || opts.draft) fail('--apply, --cleanup, --draft and --exclude belong to gojo docs finish');
  if (opts.name && (!TASK_ID_RE.test(opts.name) || taskSlug(opts.name) !== opts.name)) fail(`--name '${opts.name}' must be letters, digits, '.', '_' or '-', and start with a letter or digit`);
  const session = openDocsSession(ws, { id: opts.name || null, refs, scratch: Boolean(opts.scratch), title: opts.message });
  if (opts.json) { process.stdout.write(`${JSON.stringify(session.record, null, 2)}\n`); return; }
  const launch = sessionLaunch(ws, session.record);
  printSession(ws, session, { launch });
  if (opts.noOpen || !process.stdin.isTTY || !process.stdout.isTTY || !findOnPath('claude')) return;
  say(`opening Claude in ${launch.cwd}`);
  process.exitCode = await openClaude(launch);
}

function list(opts, ws) {
  const rows = openSessionRecords(ws).map((record) => {
    const worktree = sessionWorktree(ws, record);
    const life = taskLifecycle(record);
    return {
      name: record.id, branch: record.branch, scratch: record.scratch === true, worktree, exists: existsSync(worktree),
      lifecycle: life.state, pullRequest: life.repos[0]?.pr?.url || null, created: record.created || null,
      repositories: record.docsRepos.map((r) => ({ ref: r.ref, docs: path.join(worktree, r.docs), code: path.resolve(ws, r.code) })),
      base: homeOf(record).base || null,
    };
  });
  if (opts.json) { process.stdout.write(`${JSON.stringify(maskDeepUrls(rows), null, 2)}\n`); return; }
  if (!rows.length) { note('no open docs sessions; start one with gojo docs <group/repo>'); return; }
  for (const row of rows) {
    process.stdout.write(`${row.name}  ${row.repositories.map((r) => r.ref).join(', ')}${row.scratch ? '  (scratch)' : ''}${row.lifecycle === 'active' ? '' : `  ${row.lifecycle}`}${row.exists ? '' : '  worktree missing'}\n`);
    if (row.pullRequest) note(row.pullRequest);
  }
}

export async function run(opts) {
  const [sub, ...rest] = opts.positionals;
  if (!sub) fail(USAGE);
  const ws = requireWorkspace(opts);
  if (sub === 'list') return list(opts, ws);
  if (sub === 'view') return openDocsView(ws, rest[0] ? resolveRef(loadDomain(ws), rest[0]) : null);
  if (sub === 'finish') {
    if (opts.name || opts.scratch || opts.noOpen) fail('--name, --scratch and --no-open belong to starting a session; name the session to finish as an argument');
    return finishDocsSession(opts, ws, chooseSession(ws, rest[0]).id);
  }
  // `a/b, c/d` reaches us as two arguments.
  return start(opts, ws, [sub, ...rest].flatMap((value) => value.split(',')).map((name) => name.trim()).filter(Boolean));
}
