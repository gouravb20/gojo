import { workspaceDir } from '../core/workspace.mjs';
import { loadDomain, normalizeRepo } from '../domain/load.mjs';
import { fail, note, say, warn } from '../cli/output.mjs';
import { assertGitSource, gitRefProblem, maskGitUrl } from '../core/git.mjs';
import { sharedUntrackedText } from '../domain/workspace-git.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { countLocalFiles, isAdoptableFolder } from '../adopt.mjs';
import { probeAdoptionRemote, resolveRemoteRef } from './adoption.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { hasUserContent } from '../local-stores.mjs';
/** gojo wiki|artifacts [show|set <url> [--ref R]|unset] */
export async function cmdWikiOrArtifacts(kind, opts) {
  const ws = opts.workspacePath || workspaceDir();
  const [sub = 'show', url] = opts.positionals;
  if (sub === 'show') {
    const domain = loadDomain(ws);
    const entry = domain[kind];
    say(`${kind}: ${entry.path}/`);
    if (entry.repo) {
      note(`repository: ${maskGitUrl(entry.repo)}${entry.ref ? ` (ref ${entry.ref})` : ''}`);
      note(kind === 'wiki' ? 'cloned and locked like a declared repository' : kind === 'tasks'
        ? 'Git submodule of the workspace; works on your user branch, default branch is the team branch'
        : 'Git submodule of the workspace; gojo publish records its commit');
    } else if (kind === 'wiki') {
      note('folder tracked by the workspace repository (Markdown only)');
    } else if (hasUserContent(safeDomainPath(ws, entry.path, `${kind}.path`))) {
      warn(sharedUntrackedText(kind, entry.path), 'local-store-untracked');
    } else {
      note('local folder, not tracked by Git (empty)');
    }
    return;
  }
  if (sub === 'set') {
    if (!url) fail(`usage: gojo ${kind} set <git-url> [--ref BRANCH]`);
    assertGitSource(url, kind);
    if (opts.ref) { const p = gitRefProblem(opts.ref); if (p) fail(`--ref ${p}`); }
    // A folder with files will be adopted into the clone by the next sync: prove the
    // repository is usable now, before domain.json changes.
    const local = loadDomain(ws)[kind];
    const localDest = safeDomainPath(ws, local.path, `${kind}.path`);
    const adopting = isAdoptableFolder(localDest);
    const heads = adopting ? probeAdoptionRemote(url, opts.ref, local.path, kind) : null;
    // A wiki repository keeps its pages on a `wiki` branch; artifacts use the remote default.
    let ref = opts.ref;
    if (kind === 'wiki') {
      if (!opts.ref && heads?.has('wiki')) { note('wiki: using branch wiki'); ref = 'wiki'; }
      else ref = await resolveRemoteRef(url, opts.ref, ['wiki'], 'wiki');
    }
    updateDomain(ws, (doc) => {
      const current = doc[kind] && typeof doc[kind] === 'object' ? doc[kind] : {};
      const next = { ...current, path: current.path || kind, repo: url };
      if (ref) next.ref = ref;
      if (kind === 'wiki' && Array.isArray(doc.repositories?.wiki)) {
        // Fold a single list-style declaration into the top-level object.
        const listed = doc.repositories.wiki;
        if (listed.length > 1) fail('domain.json declares more than one wiki; keep one');
        if (listed.length && !current.path) next.path = normalizeRepo(listed[0]).path || 'wiki';
        delete doc.repositories.wiki;
      }
      doc[kind] = next;
      return doc;
    });
    say(`${kind} repository set to ${maskGitUrl(url)}`);
    if (adopting) {
      warn(`${local.path}/ has ${countLocalFiles(localDest)} local file(s); gojo sync will clone ${maskGitUrl(url)} beside it, move them in as uncommitted changes (files already on the remote win; clashes are kept as <name>.local) and register the submodule`);
    }
    note('next: gojo sync --update-lock');
    return;
  }
  if (sub === 'unset') {
    updateDomain(ws, (doc) => {
      if (!doc[kind]?.repo) return null;
      const { repo, ref, ...rest } = doc[kind];
      doc[kind] = { ...rest, path: rest.path || kind };
      return doc;
    });
    say(`${kind} repository removed from domain.json; the local folder was left in place`);
    if (kind !== 'wiki') {
      const rel = loadDomain(ws)[kind].path;
      if (hasUserContent(safeDomainPath(ws, rel, `${kind}.path`))) warn(sharedUntrackedText(kind, rel), 'local-store-untracked');
    }
    note('next: gojo sync --update-lock');
    return;
  }
  if (kind === 'artifacts' && (sub === 'url' || sub === 'open')) return artifactsAccess(ws, sub);
  fail(`unknown ${kind} subcommand: ${sub} (show|set|unset${kind === 'artifacts' ? '|url|open' : ''})`);
}

/**
 * gojo artifacts url|open: the gateway serves the artifacts folder read-only at
 * /artifacts, so a teammate's browser reaches what is in the shared artifacts
 * repository (their own clone, kept current by gojo sync). `url` prints the
 * address; `open` signs the browser in with the gateway token (a short-lived
 * cookie scoped to /artifacts) and never prints the token.
 */
async function artifactsAccess(ws, sub) {
  const { artifactsServeDir, gatewayArtifactsUrl, gatewayToken, gwInfo, gwRunning, mcpTarget } = await import('../mcp/control.mjs');
  const dir = artifactsServeDir(ws);
  if (!dir) fail('this workspace has no artifacts folder to serve (gojo artifacts set <git-url>, then gojo sync)');
  const url = gatewayArtifactsUrl();
  if (sub === 'url') {
    say(url);
    note('needs the gateway Bearer token: gojo artifacts open signs a browser in; curl callers send Authorization: Bearer <token>');
    return;
  }
  const target = mcpTarget(ws);
  if (!gwRunning(target)) fail('the MCP gateway is not running (gojo mcp up starts it)');
  const info = await gwInfo(target);
  if (!info?.artifacts) fail('the running gateway does not serve artifacts yet; gojo mcp restart applies it');
  const token = info.auth_required === false ? '' : gatewayToken();
  if (info.auth_required !== false && !token) fail('the gateway token is not readable; gojo mcp restart creates one');
  const opener = process.platform === 'darwin' ? ['open'] : process.platform === 'win32' ? ['cmd', '/c', 'start', ''] : ['xdg-open'];
  const { spawnSync } = await import('node:child_process');
  const target_url = token ? `${url}?token=${encodeURIComponent(token)}` : url;
  const r = spawnSync(opener[0], [...opener.slice(1), target_url], { stdio: 'ignore' });
  if (r.error || r.status !== 0) { warn(`could not open a browser; open ${url} yourself`); process.exitCode = 1; return; }
  say(`opened ${url}`);
}
