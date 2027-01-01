import path from 'node:path';
import { workspaceDir } from '../core/workspace.mjs';
import { loadDomain, normalizeRepo } from '../domain/load.mjs';
import { fail, note, say, softly, warn } from '../cli/output.mjs';
import { assertGitSource, gitRefProblem, maskGitUrl } from '../core/git.mjs';
import { sharedUntrackedText } from '../domain/workspace-git.mjs';
import { safeDomainPath } from '../core/paths.mjs';
import { artifactsPath, isArtifactsLink, organizationArtifacts } from '../domain/organization.mjs';
import { countLocalFiles, isAdoptableFolder } from '../adopt.mjs';
import { probeAdoptionRemote, resolveRemoteRef } from './adoption.mjs';
import { rawDomain } from '../domain/store.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { hasUserContent } from '../local-stores.mjs';
import { UserError } from '../errors.mjs';
/** The folder on disk; for artifacts that may be the link to the organization's repository. */
const outputPath = (ws, domain, kind) => (kind === 'artifacts' ? artifactsPath(ws, domain) : safeDomainPath(ws, domain[kind].path, `${kind}.path`));

/** gojo wiki|artifacts [show|set <url> [--ref R]|unset] */
export async function cmdWikiOrArtifacts(kind, opts) {
  const ws = opts.workspacePath || workspaceDir();
  const [sub = 'show', url] = opts.positionals;
  if (sub === 'show') {
    const domain = loadDomain(ws);
    const entry = domain[kind];
    say(`${kind}: ${entry.path}/`);
    const shared = kind === 'artifacts' ? organizationArtifacts(ws, domain) : null;
    if (shared) {
      for (const line of await organizationLines(ws, domain)) note(line);
    } else if (entry.repo) {
      note(`repository: ${maskGitUrl(entry.repo)}${entry.ref ? ` (ref ${entry.ref})` : ''}`);
      note(kind === 'wiki' ? 'cloned and locked like a declared repository' : kind === 'tasks'
        ? 'Git submodule of the workspace; works on your user branch, default branch is the team branch'
        : 'Git submodule of the workspace; gojo publish records its commit');
    } else if (kind === 'wiki') {
      note('folder tracked by the workspace repository (Markdown only)');
    } else if (hasUserContent(outputPath(ws, domain, kind))) {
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
    const domain = loadDomain(ws);
    const local = domain[kind];
    const localDest = outputPath(ws, domain, kind);
    const linked = kind === 'artifacts' && isArtifactsLink(ws, domain); // its files are in the organization's clone and stay there
    const adopting = !linked && isAdoptableFolder(localDest);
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
    if (linked) {
      const { unlinkArtifacts } = await import('../org-artifacts.mjs');
      unlinkArtifacts(ws, domain);
      (await import('../mcp/artifacts.mjs')).refreshArtifactsMap();
      note(`${local.path}: removed the link to the organization's artifacts; the files stay in ${organizationArtifacts(ws, domain).dir}`);
    }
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
      const domain = loadDomain(ws);
      const rel = domain[kind].path;
      if (kind === 'artifacts' && organizationArtifacts(ws, domain)) note(`${rel}/ is still the old clone; to use the organization's artifacts, move it aside before gojo sync`);
      else if (hasUserContent(outputPath(ws, domain, kind))) warn(sharedUntrackedText(kind, rel), 'local-store-untracked');
    }
    note('next: gojo sync --update-lock');
    return;
  }
  if (kind === 'artifacts' && (sub === 'url' || sub === 'open')) return artifactsAccess(ws, sub);
  if (kind === 'artifacts' && sub === 'up') return artifactsUp(ws);
  if (kind === 'artifacts' && sub === 'down') return artifactsDown(ws);
  if (kind === 'artifacts' && sub === 'status') return artifactsStatus(ws);
  if (kind === 'artifacts' && sub === 'path') { process.stdout.write(`${artifactsPath(ws, loadDomain(ws))}\n`); return; } // the bare path, for scripts
  if (kind === 'artifacts' && sub === 'publish') return artifactsPublish(ws, opts);
  if (kind === 'artifacts' && sub === 'take') return artifactsTake(ws, opts);
  if (kind === 'artifacts' && sub === 'browse') return artifactsBrowse(ws, opts);
  fail(`unknown ${kind} subcommand: ${sub} (show|set|unset${kind === 'artifacts' ? '|url|open|up|down|status|path|publish|take|browse' : ''})`);
}

/** What gojo artifacts show and status say about the organization's repository; [] when the workspace does not use one. */
async function organizationLines(ws, domain) {
  const { describeArtifacts } = await import('../org-artifacts.mjs');
  let facts;
  try { facts = describeArtifacts(ws, domain); } catch (error) { return [error.message]; }
  if (!facts) return [];
  const { shared } = facts;
  const lines = [`repository: ${maskGitUrl(shared.repo)} (${shared.ref}), the artifacts of ${shared.organization || 'the organization'}`];
  if (facts.problem) return [...lines, facts.problem];
  lines.push(facts.link.text);
  if (facts.claim.state !== 'mine') lines.push(facts.claim.text);
  // Half-arrived files would be counted as unpublished ones.
  const n = facts.interrupted ? 0 : facts.changes.length;
  lines.push(facts.interrupted || (n ? `${n} unpublished file${n === 1 ? '' : 's'}; gojo artifacts publish shares ${n === 1 ? 'it' : 'them'} with everyone who can read the repository` : 'nothing to publish'));
  if (facts.behind) lines.push(`${facts.behind} new commit${facts.behind === 1 ? '' : 's'} from teammates, not here yet${facts.interrupted ? '' : `: ${facts.waiting || 'gojo sync brings them in'}`}`);
  if (facts.left) lines.push(facts.left);
  if (facts.browsed.length) lines.push(`browsing: ${facts.browsed.join(', ')} (in ${shared.clone})`);
  return lines;
}

/** gojo artifacts publish [-m MSG]: share this workspace's folder with the organization. */
async function artifactsPublish(ws, opts) {
  if (opts.positionals.length > 1) fail('usage: gojo artifacts publish [-m MESSAGE]');
  const { publishArtifacts } = await import('../org-artifacts-publish.mjs');
  const { listed } = await import('../org-artifacts-clone.mjs');
  const { refreshArtifactsMap } = await import('../mcp/artifacts.mjs');
  let r;
  try { r = publishArtifacts(ws, loadDomain(ws), { message: opts.message }); } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return fail(error.message);
  }
  if (r.commit) say(`published ${r.folder}/: ${r.added} file${r.added === 1 ? '' : 's'} added, ${r.changed} changed, ${r.deleted.length} deleted; commit ${r.commit.slice(0, 12)} on ${r.ref}${r.claimed ? '; the folder is now claimed for this workspace' : ''}`);
  else say(`nothing to publish: ${r.folder}/ is the same as on ${r.ref}`);
  if (r.deleted.length) note(`deleted for everyone:${listed(r.deleted)}`);
  if (r.renamed.length) note(`renamed, in upper and lower case only:${listed(r.renamed.map((names) => names.join(' -> ')))}`);
  if (r.ignored.length) note(`not published, because Git ignores ${r.ignored.length === 1 ? 'this file (a .gitignore, or your own Git settings)' : `these ${r.ignored.length} files (a .gitignore, or your own Git settings)`}:${listed(r.ignored)}`);
  if (r.rewritten) note(`${r.ref} was rewritten in the repository (force-pushed); files that were taken out of it are not published again, and are removed here too`);
  if (r.left) note(r.left);
  if (r.incomplete) note(`teammates' newer files are not all here yet: ${r.incomplete}. Yours are safe`);
  refreshArtifactsMap();
}

/** gojo artifacts take <file>...: the team's version of files that were changed on both sides. */
async function artifactsTake(ws, opts) {
  const names = opts.positionals.slice(1);
  if (!names.length) fail('usage: gojo artifacts take <file>...');
  const { takeArtifacts } = await import('../org-artifacts-publish.mjs');
  const { plain } = await import('../org-artifacts-clone.mjs');
  let files;
  try { files = takeArtifacts(ws, loadDomain(ws), names); } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return fail(error.message);
  }
  for (const file of files) {
    say(`${plain(file.path)} is the team's version now`);
    if (file.kept) note(`yours is kept at ${file.kept}`);
  }
  if (files.some((file) => file.kept)) note('put your change into the file, then gojo artifacts publish');
}

/** gojo artifacts browse <folder> [--remove]: another workspace's folder, next to this one's in the shared clone. */
async function artifactsBrowse(ws, opts) {
  const [, folder, ...rest] = opts.positionals;
  if (!folder || rest.length) fail('usage: gojo artifacts browse <folder> [--remove]');
  const { browseArtifacts } = await import('../org-artifacts.mjs');
  const { refreshArtifactsMap } = await import('../mcp/artifacts.mjs');
  let r;
  try { r = browseArtifacts(ws, loadDomain(ws), folder, { remove: Boolean(opts.remove) }); } catch (error) {
    if (!(error instanceof UserError)) throw error;
    return fail(error.message);
  }
  say({
    present: `${folder}/ is already here: ${r.dir}`, added: `${folder}/ is at ${r.dir}; read it there, only its own workspace changes it`,
    removed: `${folder}/ is no longer checked out here; it stays in the repository`, 'not-browsed': `${folder}/ is not checked out here`,
    waiting: `${folder}/ was added, but its files wait: ${r.reason || 'run gojo sync'}`,
  }[r.state]);
  refreshArtifactsMap();
}

const NO_FOLDER = 'no workspace on this machine has an artifacts folder to serve (gojo artifacts set <git-url>, then gojo sync)';
const RESTART_FOR_ALL = "the running gateway serves one workspace's folder; gojo mcp restart serves every workspace's";

/** The shared browser opener (gojo artifacts open, gojo console open); resolves true when the opener ran. */
export async function openInBrowser(url) {
  return (await import('../mcp/control.mjs')).openInBrowser(url);
}

/**
 * gojo artifacts up: serve every workspace's folder at /artifacts/<workspace>/
 * and remember that choice on this machine. A running gateway mounts them in
 * place (no restart, its MCP routes keep serving); otherwise a gateway starts
 * for artifacts and the console alone, with no MCP route, credential or trust
 * prompt.
 */
async function artifactsUp(ws) {
  const { artifactsGatewayUp, gatewayArtifactsUrl, gatewayConsoleUrl, servesArtifactsMap } = await import('../mcp/control.mjs');
  const { servableArtifacts } = await import('../mcp/artifacts.mjs');
  const { setArtifactsPreference } = await import('../mcp/features.mjs');
  const rows = servableArtifacts(ws);
  if (!rows.length) fail(NO_FOLDER);
  setArtifactsPreference('enabled');
  const r = await artifactsGatewayUp(ws, { keepFullGateway: true });
  if (!r.mounted) {
    warn(r.message || 'the gateway did not report the artifacts mount (gojo mcp logs)');
    note('artifacts stay turned on for this machine; the next gojo mcp up or gojo artifacts up applies it');
    process.exitCode = 1;
    return;
  }
  if (servesArtifactsMap(r.info)) {
    say(`artifacts: serving ${rows.length} workspace${rows.length === 1 ? '' : 's'} at ${gatewayArtifactsUrl()}`);
    for (const row of rows) note(`${row.name}: ${gatewayArtifactsUrl(row.name)}`);
  } else {
    say(`artifacts: serving this workspace's folder at ${gatewayArtifactsUrl()}`);
    warn(RESTART_FOR_ALL);
  }
  note(r.started ? 'started a gateway for artifacts and the console only (no MCP routes; gojo mcp up adds them)' : 'mounted on the running gateway (no restart)');
  note(`gojo artifacts open signs a browser in; the console is at ${gatewayConsoleUrl()} (gojo console open)`);
}

/**
 * gojo artifacts down: stop serving /artifacts and remember that choice on
 * this machine. A gateway that serves MCP routes keeps running; one that served
 * only artifacts (and the console) stops.
 */
async function artifactsDown(ws) {
  const { artifactsGatewayDown } = await import('../mcp/control.mjs');
  const { setArtifactsPreference } = await import('../mcp/features.mjs');
  setArtifactsPreference('disabled');
  const r = await artifactsGatewayDown();
  if (!r.ok) {
    warn(`artifacts: ${r.message}`);
    note('artifacts stay turned off for this machine; the next gojo mcp up applies it');
    process.exitCode = 1;
    return;
  }
  say(r.stopped ? 'artifacts: unmounted; the artifacts-only gateway (and its console) stopped'
    : r.running ? 'artifacts: unmounted; the gateway keeps serving its MCP routes and the console'
      : 'artifacts: turned off on this machine (the gateway is not running)');
  note('gojo artifacts up serves them again');
}

/** domain.json as it is, or null: status and open work in a workspace whose file gojo sync would refuse. */
function declaredDomain(ws) {
  try { return softly(() => rawDomain(ws)); } catch { return null; }
}

/**
 * Where the gateway serves a linked folder under its organization's name, or
 * null when artifacts/ is not that link. `served` is false for a running
 * gateway that is too old for it (info: what the gateway says about itself).
 */
async function organizationAddresses(ws, info) {
  const domain = declaredDomain(ws);
  let shared = null;
  try { shared = softly(() => (isArtifactsLink(ws, domain) ? organizationArtifacts(ws, domain) : null)); } catch { /* the lines above say what is wrong */ }
  if (!shared) return null;
  const { organizationArtifactsUrl } = await import('../mcp/control.mjs');
  const { organization, folder } = shared;
  return { organization, folder: organizationArtifactsUrl(organization, folder), all: organizationArtifactsUrl(organization), served: !info || info.features?.artifacts_organizations === true };
}

/** gojo artifacts status: folder, this machine's choice, live mount, gateway, URL, auth. Read-only; exits 0. */
async function artifactsStatus(ws) {
  const { artifactsOnlyGateway, artifactsStatusText, gatewayArtifactsUrl, gatewayAuth, gatewayControl, gwInfo, gwRunning, REQUIRE_TOKEN_ENV, workspaceArtifactsUrl } = await import('../mcp/control.mjs');
  const { artifactsServeDir, servableArtifacts } = await import('../mcp/artifacts.mjs');
  const { artifactsPreference, featuresFile } = await import('../mcp/features.mjs');
  const dir = artifactsServeDir(ws);
  const t = gatewayControl();
  const running = gwRunning(t);
  const info = running ? await gwInfo(t, 5) : null;
  const pref = artifactsPreference();
  const auth = gatewayAuth();
  say(`artifacts: ${artifactsStatusText(ws, { running, info })}`);
  note(`folder:     ${dir ? `${path.relative(ws, dir) || '.'}/ (${dir})` : 'none'}`);
  for (const line of await organizationLines(ws, declaredDomain(ws))) note(`shared:     ${line}`);
  note(`preference: ${pref === 'default' ? 'default (served whenever a gateway with MCP routes runs)' : pref} (${featuresFile()})`);
  const routes = Array.isArray(info?.servers) ? info.servers.length : 0;
  note(`gateway:    ${!running ? 'stopped' : !info ? 'running (did not answer with this client-auth setting; gojo mcp restart)'
    : artifactsOnlyGateway(info) ? 'running for artifacts and the console only' : `running with ${routes} MCP route${routes === 1 ? '' : 's'}`}`);
  note(`mounted:    ${running && info ? (info.artifacts ? 'yes' : 'no') : 'no'}`);
  note(`url:        ${workspaceArtifactsUrl(ws, info)}`);
  const shared = await organizationAddresses(ws, info);
  if (shared) note(`shared url: ${shared.served ? `${shared.folder} (all of ${shared.organization} on this machine: ${shared.all})` : 'not served by the running gateway, which is older; gojo mcp restart changes that'}`);
  const names = servableArtifacts(ws).map((row) => row.name);
  note(`workspaces: ${names.length ? `${names.join(', ')} (all listed at ${gatewayArtifactsUrl()})` : 'none has an artifacts folder'}`);
  note(`auth:       ${auth.error ? auth.error : auth.required ? 'Bearer token or a signed-in browser (gojo artifacts open)' : `OFF (${REQUIRE_TOKEN_ENV}=0)`}`);
}

/**
 * gojo artifacts url|open: the gateway serves this workspace's artifacts folder
 * read-only at /artifacts/<workspace>/ (a workspace without one gets the page
 * that lists the others), so a teammate's browser reaches what is in the shared artifacts
 * repository (their own clone, kept current by gojo sync). `url` prints the
 * address. `open` asks the gateway for a one-time sign-in code (single use,
 * 60 seconds) and opens /_console/login?code=... with it; the gateway sets a
 * session cookie and moves the browser on to that page. The gateway token
 * never goes on a command line, into a URL or onto the screen. When the gateway
 * runs without the mount, `open` mounts it first (no restart).
 */
async function artifactsAccess(ws, sub) {
  const { gatewayControl, gwControl, gwInfo, gwRunning, gwSetArtifacts, openInBrowser, servesArtifactsMap, workspaceArtifactsUrl } = await import('../mcp/control.mjs');
  const { artifactsServeDir, artifactsWorkspaceName, servableArtifacts, writeArtifactsMap } = await import('../mcp/artifacts.mjs');
  const { artifactsPreference } = await import('../mcp/features.mjs');
  const { gatewayBase } = await import('../core/env.mjs');
  if (!servableArtifacts(ws).length) fail(NO_FOLDER);
  const target = gatewayControl();
  if (sub === 'url') {
    // An older gateway still running has no page per workspace: print the address that works.
    const live = gwRunning(target) ? await gwInfo(target, 5) : null;
    say(workspaceArtifactsUrl(ws, live));
    if (live && !servesArtifactsMap(live)) note(RESTART_FOR_ALL);
    note('needs the gateway Bearer token: gojo artifacts open signs a browser in; curl callers send Authorization: Bearer <token>');
    return;
  }
  if (!gwRunning(target)) fail('the MCP gateway is not running (gojo mcp up starts it; gojo artifacts up starts one for artifacts alone)');
  let info = await gwInfo(target);
  if (!info) fail('the running gateway did not answer with this client-auth setting; gojo mcp restart applies it');
  const signIn = info.auth_required !== false;
  // An older gateway can only take the raw token in the URL; that never goes on an opener's command line.
  if (signIn && !info.features?.console_login_bounce) fail('the running gateway predates safe sign-in; gojo mcp restart updates it');
  const perWorkspace = servesArtifactsMap(info);
  // This workspace may be new since the gateway started: the engine reads the list again.
  if (perWorkspace) writeArtifactsMap(ws);
  if (!info.artifacts || (perWorkspace && !Array.isArray(info.artifacts_workspaces))) {
    if (artifactsPreference() === 'disabled') fail('artifacts are turned off on this machine (gojo artifacts up turns them on)');
    const r = await gwSetArtifacts(true, { ws, info });
    if (!r.ok) fail(`the running gateway does not serve artifacts: ${r.message}`);
    note('mounted the artifacts on the running gateway (no restart)');
    info = await gwInfo(target) || info;
  }
  const url = workspaceArtifactsUrl(ws, info);
  const name = perWorkspace ? artifactsWorkspaceName(ws) : null;
  if (!perWorkspace) note(RESTART_FOR_ALL);
  else if (!artifactsServeDir(ws)) note('this workspace has no artifacts folder; opening the page that lists the others');
  let opened = url; // client auth off: /artifacts needs no sign-in
  if (signIn) {
    const r = await gwControl('/__control/console-login', { dest: 'artifacts', ...(name ? { workspace: name } : {}) });
    const reason = typeof r.json?.error?.message === 'string' ? r.json.error.message.slice(0, 300) : '';
    if (r.noToken) fail('the gateway token is not readable; gojo mcp restart creates one');
    if (r.status === 403) fail(`the gateway cannot sign a browser in${reason ? ` (${reason})` : ''}; curl callers send Authorization: Bearer <token>`);
    // The gateway advertised safe sign-in, so a 404 with a reason is a refusal (e.g. the mount went away meanwhile).
    if (r.restartNeeded) fail(reason ? `the gateway refused a sign-in: ${reason}` : 'the running gateway predates safe sign-in; gojo mcp restart updates it');
    if (r.status !== 200) fail(`the gateway refused a sign-in (${r.status ? `HTTP ${r.status}` : r.error || 'no answer'}); gojo mcp logs says why`);
    const code = r.json?.code;
    // Only URL-safe characters: the code goes on an opener's command line (cmd /c start on Windows).
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(code)) fail('the gateway answered without a usable sign-in code; gojo mcp restart, then try again');
    opened = `${gatewayBase().replace(/\/+$/, '')}/_console/login?code=${code}`;
  }
  if (!(await openInBrowser(opened))) { // control.mjs's sync opener (destructured above); await keeps the async wrapper safe too
    warn(signIn
      ? `could not open a browser here. The one-time sign-in link is never printed: run gojo artifacts open in a desktop session on this machine (artifacts: ${url})`
      : `could not open a browser; open ${url} yourself`);
    process.exitCode = 1;
    return;
  }
  say(`opened ${url}`);
  const shared = await organizationAddresses(ws, info);
  if (shared?.served) note(`the same folder is at ${shared.folder}; all of ${shared.organization} on this machine: ${shared.all}`);
}
