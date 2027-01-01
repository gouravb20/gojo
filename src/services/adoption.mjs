import path from 'node:path';
import fs from 'node:fs';
import { artifactsBranch, ensureTasksUserBranch, registerSharedSubmodule, sharedUntrackedText, switchTasksUserBranch, workspaceIsGitRoot } from '../domain/workspace-git.mjs';
import { assertCommit, assertGitSource, gitRefProblem, gitText, maskGitUrl, maskTextUrls, repositoryDirty } from '../core/git.mjs';
import { AGENT_NAME_RE, safeDomainPath } from '../core/paths.mjs';
import { copyLocalInto, isAdoptableFolder, isSymlinkedFolder, preflightLocalFolder, removeQuietly, siblingPath, swapIn } from '../adopt.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { ensureIgnoreRules, removeIgnoreRules } from '../domain/layout.mjs';
import { organizationArtifacts } from '../domain/organization.mjs';
import { SHARED_FOLDERS } from '../domain/load.mjs';
import { spawnSync } from 'node:child_process';
import { notClonedMessage, repositoryDestinationMissing, repositoryOriginProblem } from '../domain/repositories.mjs';
import { askText } from '../cli/prompt.mjs';
import { hasUserContent } from '../local-stores.mjs';
import { guardedGitText } from '../git-guard.mjs';
/**
 * Artifacts are HTML and Markdown outputs shared through their own repository,
 * mounted as a submodule of the workspace. They are cloned on a branch (never
 * a detached lock commit) and stay out of domain.lock.json: they change too
 * often to pin, and gojo publish records the current commit as the gitlink.
 */
export function reconcileSharedFolder(ws, domain, key, options = {}) {
  reconcileSharedFolderCore(ws, domain, key, options);
  if (key === 'tasks' && domain.tasks.repo) ensureTasksUserBranch(ws, domain);
}

export const adoptionRecovery = (rel, key) =>
  `Nothing was changed. Fix access, or move ${rel}/ aside and run gojo sync, then copy the files back; ` +
  `gojo ${key === 'tasks' ? 'task repo' : key} unset reverts the declaration`;

/** The line of Git's stderr that says why it failed (the `fatal:` line, else the first). */
export function gitFailureReason(stderr, fallback = 'git failed') {
  const lines = String(stderr || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(fatal|error):/.test(l)) || lines[0] || fallback;
  return maskTextUrls(line.replace(/^(fatal|error):\s*/, ''));
}

export function adoptableFolder(ws, domain, key) {
  const entry = domain[key];
  if (!entry?.repo) return null;
  const dest = safeDomainPath(ws, entry.path, `${key}.path`);
  if (isSymlinkedFolder(dest)) {
    fail(`cannot adopt ${entry.path}/: it is a symlink to a folder with files, and replacing the link would relocate your data. Point ${key}.path at the real folder, or remove the link`);
  }
  return isAdoptableFolder(dest) ? { entry, dest } : null;
}

/** True when the workspace repository tracks the folder's files as normal files (submodule mode only). */
export function trackedInWorkspace(ws, domain, rel) {
  if (domain.repositories.submodules === false || !workspaceIsGitRoot(ws)) return false;
  return Boolean(gitText(ws, ['ls-files', '--', rel.replace(/^\/+|\/+$/g, '')]));
}

/** Keep an adoption sibling out of `git status` with an exact line in the local-only .git/info/exclude. */
export function excludeLocally(ws, absolute, add = true) {
  try {
    const gitDir = path.join(ws, '.git');
    if (!fs.lstatSync(gitDir).isDirectory()) return;
    const rel = path.relative(path.resolve(ws), path.resolve(absolute)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..')) return;
    const file = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (add) ensureIgnoreRules(file, [`/${rel}/`]);
    else removeIgnoreRules(file, [`/${rel}/`]);
  } catch { /* no workspace repository, or an unwritable exclude file */ }
}

export function adoptLocalFolders(ws, domain, locks = null) {
  const found = ['wiki', ...SHARED_FOLDERS].map((key) => ({ key, ...adoptableFolder(ws, domain, key) })).filter((item) => item.entry);
  // Check every folder before the first write: a refusal leaves everything untouched.
  for (const { key, entry, dest } of found) {
    assertGitSource(entry.repo, key);
    preflightLocalFolder(dest, entry.path);
    const rel = entry.path.replace(/^\/+|\/+$/g, '');
    const stagedGitlink = (gitText(ws, ['ls-files', '--stage', '--', rel]) || '').startsWith('160000 ')
      && !(gitText(ws, ['ls-tree', 'HEAD', '--', rel]) || '').startsWith('160000 ');
    // A default sync may deliberately leave only its own new gitlink staged.
    // That must not make the next adoption look like unrelated user edits.
    if (!stagedGitlink && trackedInWorkspace(ws, domain, entry.path) && gitText(ws, ['status', '--porcelain', '--', entry.path])) {
      fail(`cannot adopt ${entry.path}/: it has uncommitted changes in the workspace repository. Commit or stash them first, then run gojo sync`);
    }
  }
  for (const item of found) adoptFolder(ws, domain, item, locks);
  return new Set(found.map((item) => item.entry.path));
}

export function adoptFolder(ws, domain, { key, entry, dest }, locks) {
  const rel = entry.path;
  const tracked = trackedInWorkspace(ws, domain, rel);
  const tmp = siblingPath(dest, 'adopt');
  // The wiki is locked: when a lock entry exists the clone must be at that commit, like any locked repository.
  const lockedCommit = key === 'wiki' ? locks?.[rel]?.commit : null;
  if (lockedCommit) assertCommit(lockedCommit, `domain.lock.json repositories.${rel}`);
  say(`adopting ${rel}/ into a clone of ${maskGitUrl(entry.repo)}${lockedCommit ? ` at ${lockedCommit.slice(0, 12)}` : ''}`);
  excludeLocally(ws, tmp);
  const args = ['clone'];
  if (lockedCommit) args.push('--no-checkout');
  if (entry.ref) args.push('--branch', entry.ref);
  args.push('--', entry.repo, tmp);
  const abandon = () => { removeQuietly(tmp); excludeLocally(ws, tmp, false); };
  const clone = spawnSync('git', args, { encoding: 'utf8' });
  if (clone.status !== 0) {
    abandon();
    fail(`could not adopt ${rel}/: cannot clone ${maskGitUrl(entry.repo)} (${gitFailureReason(clone.stderr, 'git clone failed')}). ${adoptionRecovery(rel, key)}`);
  }
  if (lockedCommit) {
    const checkout = spawnSync('git', ['-C', tmp, 'checkout', '--detach', lockedCommit], { encoding: 'utf8' });
    if (checkout.status !== 0) {
      abandon();
      fail(`could not adopt ${rel}/: locked commit ${lockedCommit} is unavailable (${gitFailureReason(checkout.stderr)}). ${adoptionRecovery(rel, key)}`);
    }
  }
  if (gitText(tmp, ['rev-parse', '--verify', 'HEAD']) === null) {
    abandon();
    fail(`could not adopt ${rel}/: ${maskGitUrl(entry.repo)} has no commits; push an initial commit first. ${adoptionRecovery(rel, key)}`);
  }
  let copied;
  let ignored = [];
  let swapped;
  try {
    // Tasks live on the user's branch, so the adopted files land there.
    if (key === 'tasks') switchTasksUserBranch(tmp, domain);
    copied = copyLocalInto(dest, tmp);
    const adoptedFiles = copied.mapping.filter((m) => m.kind === 'file' || m.kind === 'symlink')
      .map((m) => path.relative(tmp, m.to).split(path.sep).join('/'));
    if (adoptedFiles.length) {
      const check = spawnSync('git', ['-C', tmp, 'check-ignore', '-z', '--stdin'], { encoding: 'utf8', input: `${adoptedFiles.join('\0')}\0` });
      if (check.status === 0) ignored = (check.stdout || '').split('\0').filter(Boolean);
    }
    swapped = swapIn(dest, tmp);
  } catch (e) {
    abandon();
    throw e;
  }
  excludeLocally(ws, tmp, false);
  excludeLocally(ws, swapped.prev);
  if (tracked) {
    const rm = spawnSync('git', ['-C', ws, 'rm', '-r', '--cached', '-q', '--', rel.replace(/^\/+|\/+$/g, '')], { encoding: 'utf8' });
    if (rm.status !== 0) warn(`${rel}: could not drop the tracked files from the workspace index: ${(rm.stderr || '').trim().slice(-200)}`);
  }
  say(`adopted ${rel}/: ${copied.copied - copied.kept} file(s) moved into the clone as uncommitted changes, ${copied.collisions.length} kept as .local`);
  for (const c of copied.collisions) note(`${rel}/${c.rel} -> ${rel}/${c.to} (the remote already has a different ${c.rel})`);
  if (ignored.length) note(`${ignored.length} adopted file(s) are ignored by the repository's .gitignore and will not be committed (e.g. ${rel}/${ignored[0]})`);
  note(`your original folder is kept at ${swapped.prev}; once you have checked the clone, remove it with: rm -rf '${swapped.prev}'`);
  note(key === 'tasks'
    ? 'next: gojo task save, then gojo task land'
    : key === 'wiki'
      ? `next: commit and push from ${rel}/ (or a worktree), then gojo sync --update-lock`
      : `next: commit and push from ${rel}/ (or from a worktree: gojo worktree create ${key} <task>)`);
}

export function reconcileSharedFolderCore(ws, domain, key, { deferSubmoduleRegistration = false, commit = false } = {}) {
  const artifacts = domain[key];
  // The organization's artifacts repository: syncOrganizationArtifacts clones and links it.
  if (key === 'artifacts' && organizationArtifacts(ws, domain)) return;
  const dest = safeDomainPath(ws, artifacts.path, `${key}.path`);
  if (!artifacts.repo) {
    fs.mkdirSync(dest, { recursive: true });
    // An empty local store is valid; warn only once there is something to lose.
    if (hasUserContent(dest)) warn(sharedUntrackedText(key, artifacts.path), 'local-store-untracked');
    return;
  }
  assertGitSource(artifacts.repo, key);
  if (repositoryDestinationMissing(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    say(`cloning ${key} ${artifacts.path}`);
    const args = ['clone'];
    if (artifacts.ref) args.push('--branch', artifacts.ref);
    args.push('--', artifacts.repo, dest);
    const r = spawnSync('git', args, { encoding: 'utf8' });
    if (r.status !== 0) fail(`could not clone ${key} ${maskGitUrl(artifacts.repo)}: ${maskTextUrls((r.stderr || '').trim().slice(-500))}`);
    if (!deferSubmoduleRegistration) registerSharedSubmodule(ws, domain, key, { commit });
    return;
  }
  if (!fs.existsSync(path.join(dest, '.git'))) {
    fail(notClonedMessage(key, artifacts.path));
  }
  const origin = repositoryOriginProblem(ws, artifacts, dest);
  if (origin && !origin.missing) warn(`${artifacts.path}: ${origin.text}; the remote was not changed`);
  else if (!origin && !deferSubmoduleRegistration) registerSharedSubmodule(ws, domain, key, { commit });
  if (gitText(dest, ['symbolic-ref', '-q', '--short', 'HEAD'])) return;
  // A recursive submodule update leaves the checkout detached at the gitlink;
  // commits made there would be lost, so move a clean checkout onto its branch.
  const branch = artifactsBranch(dest, artifacts.ref);
  if (branch && !repositoryDirty(dest)) {
    const sw = spawnSync('git', ['-C', dest, 'switch', branch], { encoding: 'utf8' });
    if (sw.status === 0) { note(`${artifacts.path}: switched from a detached HEAD to ${branch}`); return; }
  }
  warn(`${artifacts.path} is on a detached HEAD; check out a branch before committing ${key}`);
}

/** Wiki files that are not Markdown (.order and dotfiles are allowed). */
export function wikiNonMarkdownFiles(ws, domain) {
  const dir = safeDomainPath(ws, domain.wiki.path, 'wiki.path');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  let rels = null;
  // Guarded: a wiki/ folder that came with a pull may pose as a repository whose config names commands.
  if (guardedGitText(dir, ['rev-parse', '--show-toplevel']) !== null) {
    const listed = guardedGitText(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.']);
    if (listed !== null) rels = listed.split('\0').filter(Boolean);
  }
  if (!rels) {
    rels = [];
    const walk = (abs, rel) => {
      for (const name of fs.readdirSync(abs)) {
        if (name === '.git') continue;
        const childAbs = path.join(abs, name);
        const childRel = rel ? `${rel}/${name}` : name;
        if (fs.lstatSync(childAbs).isDirectory()) walk(childAbs, childRel);
        else rels.push(childRel);
      }
    };
    walk(dir, '');
  }
  const allowed = (rel) => {
    const base = rel.split('/').pop();
    return /\.md$/i.test(base) || base === '.order' || base.startsWith('.');
  };
  return rels.filter((rel) => !allowed(rel)).sort();
}

/**
 * Where a Git remote says a repository lives: { group, repo } from the URL
 * alone. Azure DevOps URLs carry organization/project/repo; the organization
 * (the "profile name" prefix) is ignored and the project becomes the group
 * directory. Other hosts use owner/repo. Local paths and unrecognized shapes
 * return null so the caller can fall back.
 */
export function remoteLocation(url) {
  let s = String(url || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  let host = '';
  let segments = null;
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(s);
  const scheme = /^(?:ssh|https?|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(s);
  if (scp) { host = scp[1]; segments = scp[2]; }
  else if (scheme) { host = scheme[1]; segments = scheme[2]; }
  else return null;
  host = host.toLowerCase();
  let parts;
  try { parts = segments.split('/').filter(Boolean).map((p) => decodeURIComponent(p)); } catch { return null; }
  let group; let repo;
  const ado = host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com' || host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
    // v3/<organization>/<project>/<repo>
    if (parts[0] === 'v3' && parts.length === 4) [, , group, repo] = parts;
  } else if (ado) {
    // <organization>/<project>/_git/<repo>, or <project>/_git/<repo> on <org>.visualstudio.com
    const git = parts.indexOf('_git');
    if (git >= 1 && git === parts.length - 2) { repo = parts[git + 1]; group = parts[git - 1]; }
  } else if (parts.length === 2) {
    [group, repo] = parts;
  }
  const safe = (v) => typeof v === 'string' && AGENT_NAME_RE.test(v) && v !== '.' && v !== '..';
  if (safe(group) && safe(repo)) return { group, repo };
  // A recognized Azure DevOps URL that does not yield safe directory names must
  // not silently land in the team directory.
  return ado ? { invalid: true } : null;
}

/** First of `candidates` that exists as a branch on the remote; null when none. */
export function detectRemoteBranch(url, candidates) {
  const refs = candidates.map((c) => `refs/heads/${c}`);
  const r = spawnSync('git', ['ls-remote', '--heads', '--', url, ...refs], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.status !== 0) {
    fail(`could not reach ${maskGitUrl(url)} to look for ${candidates.join(' or ')}: ${maskTextUrls((r.stderr || r.error?.message || '').trim().slice(-300))}\n  pass --ref BRANCH to skip the check`);
  }
  const found = new Set((r.stdout || '').split(/\r?\n/).map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1]).filter(Boolean));
  return candidates.find((c) => found.has(c)) || null;
}

/**
 * Fail before domain.json changes when the repository a local folder would be adopted into
 * is unusable. Returns the remote's branch names (so the wiki branch check needs no second call).
 */
export function probeAdoptionRemote(url, ref, rel, kind) {
  const r = spawnSync('git', ['ls-remote', '--heads', '--', url], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const refuse = (reason) => fail(`cannot set the ${kind} repository to ${maskGitUrl(url)}: ${reason}. ${rel}/ has local files that gojo would adopt into it. ${adoptionRecovery(rel, kind)}`);
  if (r.status !== 0) refuse(`cannot reach it (${gitFailureReason(r.stderr || r.error?.message, 'ls-remote failed')})`);
  const heads = new Set((r.stdout || '').split(/\r?\n/).map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1]).filter(Boolean));
  if (!heads.size) refuse('it has no commits; push an initial commit first');
  if (ref && !heads.has(ref)) refuse(`there is no branch ${ref} on it`);
  return heads;
}

/** --ref, else the first branch of `candidates` on the remote, else ask (interactive) or fail. */
export async function resolveRemoteRef(url, explicit, candidates, label) {
  if (explicit) return explicit;
  const found = detectRemoteBranch(url, candidates);
  if (found) { note(`${label}: using branch ${found}`); return found; }
  const wanted = candidates.join(' or ');
  if (process.stdin.isTTY) {
    const answer = await askText(`${label}: no ${wanted} branch on ${maskGitUrl(url)}. Branch to use`);
    const problem = gitRefProblem(answer);
    if (problem) fail(`branch ${problem}`);
    return answer;
  }
  return fail(`${label}: ${maskGitUrl(url)} has no ${wanted} branch; pass --ref BRANCH`);
}
