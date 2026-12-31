// Where the docs of an open docs session go: the text the guard gives when a
// write lands in the code instead, and what session start says about it. The
// paths come from the task records. GOJO_DOCS_DIR only picks among them.
import path from 'node:path';
import { DOC_EXTENSIONS, redirectedDoc } from './docs-rules.mjs';
import { openDocsSessions } from './docs-sessions.mjs';
import { real, within } from './real-path.mjs';

/** Sessions narrowed to the one whose docs folder GOJO_DOCS_DIR names, when it names one of them. */
function preferred(sessions, docsDir = process.env.GOJO_DOCS_DIR) {
  if (sessions.length < 2 || !docsDir || !path.isAbsolute(docsDir)) return sessions;
  const wanted = real(docsDir);
  const named = sessions.filter((s) => s.repos.some((r) => real(r.docs) === wanted));
  return named.length ? named : sessions;
}

/** The open sessions of `info` ({ ws }), read once: one shell command can name hundreds of files. */
const sessionsOf = (info) => (info.docsSessions ??= openDocsSessions(info.ws));

/** Open docs sessions about the repository `ref`. `info` is agent.findWorkspace's answer for this hook call. */
export const docsSessionsFor = (info, ref) => preferred(sessionsOf(info).filter((s) => s.repos.some((r) => r.ref === ref)));

/** Open docs sessions `dir` belongs to: in their docs worktree, or in the code of one of their repositories. */
export function docsSessionsAt(ws, dir) {
  const at = real(dir);
  return preferred(openDocsSessions(ws).filter((s) => within(at, real(s.worktree)) || s.repos.some((r) => within(at, real(r.code)))));
}

/** The open scratch session whose throwaway copy holds `target` (a real path), as { session, repo, code }, or null. */
export function scratchAt(info, target) {
  info.scratchCopies ??= sessionsOf(info).filter((session) => session.scratch)
    .flatMap((session) => session.repos.map((repo) => ({ session, repo, code: real(repo.code) })));
  return info.scratchCopies.find(({ code }) => within(target, code)) || null;
}

/** "write this file to <path> instead", for the file at `relative` in the repository `ref`. */
export function redirectText(sessions, ref, relative) {
  const rest = redirectedDoc(relative).split('/');
  const found = sessions.map((s) => ({ id: s.id, file: path.join(s.repos.find((r) => r.ref === ref).docs, ...rest) }));
  if (found.length === 1) return `Docs session ${found[0].id} is open for ${ref}: write this file to ${found[0].file} instead`;
  return `Docs sessions are open for ${ref}: write this file in the one you are working on instead, ${found.map((f) => `${f.file} (${f.id})`).join(' or ')}`;
}

/** What session start says inside a docs session: the folders, the rule and how to send the docs. */
export function docsSessionLines(sessions) {
  const lines = [];
  for (const s of sessions) {
    lines.push(`Docs session ${s.id}: docs about ${s.repos.map((r) => r.ref).join(', ')} go to a docs folder outside the code. The team reviews them in one pull request.`);
    for (const r of s.repos) {
      lines.push(`  ${r.ref}: write docs in ${r.docs}${path.sep}`);
      lines.push(`  ${' '.repeat(r.ref.length)}  read the code in ${r.code}${path.sep} (${s.scratch ? 'a scratch copy: builds, tests and temporary files are fine there, and it is never pushed' : 'read-only'})`);
    }
  }
  if (lines.length) {
    const example = sessions[0].repos[0]?.docs;
    if (example) lines.push(`Keep the relative path a skill asks for, without a leading docs/: docs/ARCHITECTURE.md is ${path.join(example, 'ARCHITECTURE.md')}. This holds for every ${DOC_EXTENSIONS.join(', ')} file.`);
    lines.push('Do not commit or push the docs: gojo docs finish shows what would be sent, and gojo docs finish --apply opens the pull request after the user confirms.');
  }
  return lines;
}
