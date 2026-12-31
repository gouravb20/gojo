// The Docs view: a workspace's context files, the docs about each repository, its wiki,
// and the drafts of open docs sessions. Read-only; #/docs/... addresses (router.js).
import { useEffect, useRef, useState } from 'react';
import { API_BASE } from '../api.js';
import { chosenDocument, docHref, documents, findDocument, isDiagram, isImage, REPOSITORY_RE, resolveLink } from '../doc-paths.js';
import { useResource } from '../hooks.js';
import { anchorId, Diagram, Markdown, Picture } from '../markdown.jsx';
import { docFile, href } from '../router.js';
import { Badge, Empty, ErrorNote, Loading, Terminal } from '../ui.jsx';
import { askWorker } from '../workers.js';

export const DRAFT = 'draft, not merged';
const DELETED = 'deleted in draft';
const Note = ({ text, sessions }) => <span className="draft-note"> <Badge tone="warn">{text}</Badge> {sessions.join(', ')}</span>;

/** [{ name, path, doc }] as folders: { folders: Map name -> node, docs: [entry] }. */
function nest(entries) {
  const root = { folders: new Map(), docs: [] };
  for (const { parts, doc } of entries) {
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.folders.has(part)) node.folders.set(part, { folders: new Map(), docs: [] });
      node = node.folders.get(part);
    }
    node.docs.push({ name: parts[parts.length - 1], doc });
  }
  return root;
}

const contains = (node, current) => node.docs.some((d) => d.doc === current) || [...node.folders.values()].some((n) => contains(n, current));

function Folder({ node, workspace, current, open = 0 }) {
  return (
    <ul>
      {[...node.folders].sort(([a], [b]) => a.localeCompare(b)).map(([name, child]) => (
        <li key={`f:${name}`}>
          <details open={open > 0 || contains(child, current)}>
            <summary>{name}</summary>
            <Folder node={child} workspace={workspace} current={current} open={open - 1} />
          </details>
        </li>
      ))}
      {node.docs.map(({ name, doc }) => (
        <li key={`${doc.area}:${doc.session || ''}:${doc.path}`}>
          <a href={docHref(workspace, doc)} aria-current={doc === current ? 'page' : undefined}>
            {name}{doc.session ? <Note text={DRAFT} sessions={[doc.session]} /> : null}
            {doc.deletedIn.length ? <Note text={DELETED} sessions={doc.deletedIn} /> : null}
          </a>
        </li>
      ))}
    </ul>
  );
}

function Branch({ title, id, entries, none, open, ...rest }) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {entries.length ? <Folder node={nest(entries)} open={open} {...rest} /> : <Empty>{none}</Empty>}
    </section>
  );
}

export function DocsTree({ docs, workspace, current }) {
  const parts = (doc) => ({ parts: doc.path.split('/'), doc });
  const byName = (a, b) => a.path.toLowerCase().localeCompare(b.path.toLowerCase()) || (a.session ? 1 : 0) - (b.session ? 1 : 0);
  const shared = docs.filter((doc) => doc.area !== 'wiki').sort(byName);
  const repositories = shared.filter((doc) => REPOSITORY_RE.test(doc.path)).map((doc) => ({ parts: doc.path.split('/').slice(1), doc }));
  const common = { workspace, current };
  return (
    <nav className="docs-tree" aria-label="Documents">
      <Branch title="Workspace" id="docs-context" entries={shared.filter((doc) => !REPOSITORY_RE.test(doc.path)).map(parts)} none="No context files yet." {...common} />
      <Branch title="Repositories" id="docs-repositories" entries={repositories} open={1} none="No docs about a repository yet." {...common} />
      <Branch title="Wiki" id="docs-wiki" entries={docs.filter((doc) => doc.area === 'wiki').map(parts)} none="No wiki pages yet." {...common} />
    </nav>
  );
}

/** Says that a document is a draft, or that one exists, and links the other version. */
export function VersionNote({ docs, doc, workspace }) {
  if (doc.session) {
    const merged = findDocument(docs, { area: 'context', path: doc.path });
    return (
      <p className="alert alert-warn"><strong>{DRAFT}</strong> · docs session {doc.session}{' '}
        {merged ? <a href={docHref(workspace, merged)}>Show the merged version</a> : '(there is no merged version yet)'}
      </p>
    );
  }
  if (doc.deletedIn.length) return <p className="alert alert-warn"><strong>{DELETED}</strong> · docs session {doc.deletedIn.join(', ')}</p>;
  const drafts = docs.filter((other) => other.session && doc.area === 'context' && other.path === doc.path);
  if (!drafts.length) return null;
  return (
    <p className="alert alert-info">An open docs session changes this document:{' '}
      {drafts.map((draft, i) => <span key={draft.session}>{i ? ', ' : ''}<a href={docHref(workspace, draft)}>{draft.session}</a></span>)}
    </p>
  );
}

const FRONT_MATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** The Markdown file `text` as { front, tokens }, parsed in the worker; { text, problem } when that fails. */
async function parseMarkdown(text, wanted) {
  const front = FRONT_MATTER.exec(text);
  try {
    const { tokens } = await askWorker('markdown', { text: front ? text.slice(front[0].length) : text }, wanted);
    return { front: front ? front[1] : null, tokens };
  } catch (error) { return { text, problem: error.message }; }
}

/** A document's content: an image, a Mermaid file or Markdown. `content` is what loadContent returned. */
export function DocumentBody({ tree, workspace, doc, content }) {
  const view = {
    resolve: (target) => resolveLink(tree, doc, target),
    href: (to, heading) => docHref(workspace, to, heading),
    file: (to) => API_BASE + docFile(workspace, to),
  };
  if (isImage(doc.path)) return <p><Picture key={view.file(doc)} src={view.file(doc)} alt={doc.path.split('/').pop()} /></p>;
  if (isDiagram(doc.path)) return <Diagram source={content.text} />;
  if (content.problem) {
    return (
      <>
        <p className="alert alert-warn" role="status">This document is shown as plain text: {content.problem}</p>
        <pre tabIndex={0}><code>{content.text}</code></pre>
      </>
    );
  }
  return (
    <>
      {content.front ? <details className="front-matter"><summary>Front matter</summary><pre tabIndex={0}><code>{content.front}</code></pre></details> : null}
      {content.tokens.length ? <Markdown tokens={content.tokens} view={view} /> : <Empty>This document is empty.</Empty>}
    </>
  );
}

async function loadContent(client, workspace, doc, wanted) {
  if (isImage(doc.path)) return {};
  const text = await client.document(docFile(workspace, doc));
  return isDiagram(doc.path) ? { text } : parseMarkdown(text, wanted);
}

function Document({ client, tree, docs, workspace, doc, heading }) {
  const [state, setState] = useState({ doc: null, content: null, error: null });
  const article = useRef(null);
  const visited = useRef(false);
  const key = docHref(workspace, doc);
  useEffect(() => {
    let live = true;
    setState({ doc: null, content: null, error: null });
    loadContent(client, workspace, doc, () => live).then(
      (content) => { if (live) setState({ doc: key, content, error: null }); },
      (error) => { if (live) setState({ doc: key, content: null, error }); },
    );
    return () => { live = false; };
  }, [client, key]);
  const ready = state.doc === key && state.content;
  useEffect(() => {
    if (!ready) return;
    const target = heading ? document.getElementById(anchorId(heading)) : null;
    if (target) target.scrollIntoView();
    else if (visited.current) window.scrollTo(0, 0);
    // after following a link, the keyboard and a screen reader continue in the document
    if (visited.current && article.current) article.current.focus({ preventScroll: true });
    visited.current = true;
  }, [ready, heading]);
  const base = doc.area === 'wiki' ? tree.wiki.path : tree.context.path;
  return (
    <article className="card doc" ref={article} tabIndex={-1} aria-label={doc.path}>
      <p className="doc-path"><code>{base}/{doc.path}</code></p>
      <VersionNote docs={docs} doc={doc} workspace={workspace} />
      {state.error ? <ErrorNote error={state.error} title="Could not show this document" />
        : ready ? <DocumentBody tree={tree} workspace={workspace} doc={doc} content={state.content} /> : <Loading />}
    </article>
  );
}

function Picker({ names, workspace }) {
  if (names.length < 2) return <p className="subtitle">Workspace {workspace}. Read-only.</p>;
  return (
    <p className="subtitle">
      <label>Workspace{' '}
        <select value={workspace} onChange={(event) => { window.location.hash = href.docs(event.target.value); }}>
          {names.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>{' '}Read-only.
    </p>
  );
}

/** Why a route shows no document. */
export function NoDocument({ route, empty }) {
  if (route.repository) {
    return (
      <div className="card"><p>There are no docs about {route.repository} yet. Start them with:</p>
        <Terminal lines={[`gojo docs ${route.repository}`]} />
      </div>
    );
  }
  if (empty) return <div className="card"><Empty>This workspace has no docs yet.</Empty></div>;
  return <div className="card"><p>This document does not exist, or its docs session is closed. Choose one from the list.</p></div>;
}

export function DocsView({ names, workspace, tree, route, client }) {
  const docs = documents(tree);
  const chosen = chosenDocument(tree, route);
  const current = chosen && findDocument(docs, chosen);
  return (
    <div className="page docs-page">
      <h1>Docs</h1>
      <Picker names={names} workspace={workspace} />
      {tree.truncated ? <p className="alert alert-warn" role="status">There are more files than this view lists.</p> : null}
      <div className="docs-layout">
        <DocsTree docs={docs} workspace={workspace} current={current} />
        {current ? <Document client={client} tree={tree} docs={docs} workspace={workspace} doc={current} heading={route.heading} />
          : <NoDocument route={route} empty={!docs.length} />}
      </div>
    </div>
  );
}

function Workspace({ client, names, workspace, route }) {
  const res = useResource(() => client.docsTree(workspace), [client, workspace]);
  // A link to a document that is not listed: it may be new, so read the list once more.
  const key = JSON.stringify([route.doc, route.repository]);
  const asked = useRef(null);
  useEffect(() => {
    if (res.loading || !res.data || asked.current === key || chosenDocument(res.data, route)) return;
    asked.current = key;
    res.reload();
  }, [key, res.loading]);
  // a workspace whose first docs are still to come is not in the list yet
  if (res.data) return <DocsView names={names.includes(workspace) ? names : [...names, workspace]} workspace={workspace} tree={res.data} route={route} client={client} />;
  return <div className="page"><h1>Docs</h1>{res.error ? <ErrorNote error={res.error} title="Could not load the docs" /> : <Loading />}</div>;
}

export function DocsPage({ client, route }) {
  const res = useResource(() => client.docs(), [client]);
  if (!res.data) return <div className="page"><h1>Docs</h1>{res.error ? <ErrorNote error={res.error} title="Could not load the docs" /> : <Loading />}</div>;
  const names = res.data.workspaces.map((w) => w.name);
  const workspace = route.workspace || names[0];
  if (!workspace) return <div className="page"><h1>Docs</h1><Empty>No workspace on this machine has docs yet.</Empty></div>;
  return <Workspace key={workspace} client={client} names={names} workspace={workspace} route={route} />;
}
