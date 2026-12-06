// Path-scoped Git index snapshots. Restoration starts from the CURRENT index
// and replaces only journaled paths, so staging by another actor survives.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

const run = (ws, args, env = {}) => spawnSync('git', ['-C', ws, ...args], {
  encoding: 'utf8', maxBuffer: 1024 * 1024, env: { ...process.env, ...env },
});
const output = (ws, args, label, env = {}) => {
  const r = run(ws, args, env);
  if (r.error || r.status !== 0) throw new UserError(`${label}: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(-1000)}`);
  return r.stdout || '';
};

function entries(ws, rel) {
  const text = output(ws, ['ls-files', '--stage', '-z', '--', rel], `could not snapshot index entry ${rel}`);
  return text.split('\0').filter(Boolean).map((line) => {
    const match = /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/.exec(line);
    if (!match) throw new UserError(`could not parse index entry for ${rel}`);
    return { mode: match[1], sha: match[2], stage: Number(match[3]), path: match[4] };
  });
}

function intentToAdd(ws, rel) {
  const r = run(ws, ['ls-files', '--debug', '--', rel]);
  if (r.status !== 0) return false;
  // CE_INTENT_TO_ADD is 0x20000000 in Git's index flags.
  return /flags:\s*[0-9a-f]*[2-9a-f][0-9a-f]{7}\b/i.test(r.stdout || '') && /flags:\s*[0-9a-f]*2[0-9a-f]{7}\b/i.test(r.stdout || '');
}

/**
 * Snapshot exact path entries, including deletions, conflict stages and
 * intent-to-add. The snapshot is in memory; no user-visible ref is created.
 */
export function createIndexJournal(ws, paths) {
  const root = path.resolve(ws);
  const unique = [...new Set(paths.filter(Boolean))];
  const gitDir = output(root, ['rev-parse', '--absolute-git-dir'], 'could not resolve Git directory').trim();
  const indexFile = output(root, ['rev-parse', '--git-path', 'index'], 'could not resolve Git index').trim();
  const before = new Map(unique.map((rel) => [rel, { entries: entries(root, rel), intentToAdd: intentToAdd(root, rel) }]));
  let restored = false;
  return {
    paths: unique,
    restore() {
      if (restored || !unique.length) return;
      const temporary = path.join(gitDir, `gojo-index-restore-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      const env = { GIT_INDEX_FILE: temporary };
      try {
        fs.copyFileSync(indexFile, temporary, fs.constants.COPYFILE_EXCL);
        for (const [rel, snapshot] of before) {
          // Empty index-info removes every stage for this path in the COPY.
          output(root, ['update-index', '-z', '--index-info'], `could not clear journaled index entry ${rel}`, env);
          const clear = `0 0000000000000000000000000000000000000000\t${rel}\0`;
          const cleared = run(root, ['update-index', '-z', '--index-info'], { ...env });
          // The helper above cannot accept stdin; use spawnSync directly.
          void clear; void cleared;
          const remove = run(root, ['update-index', '--force-remove', '--', rel], env);
          if (remove.error || remove.status !== 0) throw new UserError(`could not clear journaled index entry ${rel}: ${(remove.stderr || remove.error?.message || '').trim()}`);
          if (snapshot.intentToAdd) {
            const added = run(root, ['add', '-N', '--', rel], env);
            if (added.error || added.status !== 0) throw new UserError(`could not restore intent-to-add for ${rel}: ${(added.stderr || added.error?.message || '').trim()}`);
          } else if (snapshot.entries.length) {
            const input = `${snapshot.entries.map((entry) => `${entry.mode} ${entry.sha} ${entry.stage}\t${entry.path}`).join('\0')}\0`;
            const restoredEntries = spawnSync('git', ['-C', root, 'update-index', '-z', '--index-info'], {
              encoding: 'utf8', input, env: { ...process.env, ...env }, maxBuffer: 1024 * 1024,
            });
            if (restoredEntries.error || restoredEntries.status !== 0) throw new UserError(`could not restore index entry ${rel}: ${(restoredEntries.stderr || restoredEntries.error?.message || '').trim()}`);
          }
        }
        const realIndex = path.isAbsolute(indexFile) ? indexFile : path.join(root, indexFile);
        fs.renameSync(temporary, realIndex);
        restored = true;
      } catch (error) {
        try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
        throw error;
      }
    },
  };
}
