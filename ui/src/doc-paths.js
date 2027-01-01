// Which document an address or a link means. Pure functions over the tree the gateway
// sends (GET /docs/<workspace>); a document is { area: 'context' | 'wiki' | 'draft',
// session: <docs session, for a draft> | null, path: <below the area> }.
import { href } from './router.js';

export const REPOSITORY_RE = /^repos\/([^/]+)\/([^/]+)\/(.+)$/;
const extension = (path) => (/\.[a-z]+$/.exec(path.toLowerCase()) || [''])[0];
export const isImage = (path) => ['.svg', '.png'].includes(extension(path));
export const isDiagram = (path) => ['.mmd', '.mermaid'].includes(extension(path));

/** `make(key)`, made once per key object: a page asks for the same tree again with every link. */
const once = (make) => {
  const known = new WeakMap();
  return (key) => { if (!known.has(key)) known.set(key, make(key)); return known.get(key); };
};

/**
 * Every document of a workspace, merged ones first: [{ area, session, path, size, state?,
 * deletedIn }]; `deletedIn` names the docs sessions that delete a merged document.
 */
export const documents = once((tree) => {
  const gone = (file) => file.state === 'deleted';
  const deletedIn = Object.create(null);
  for (const { session, files } of tree.drafts || []) for (const { path } of files.filter(gone)) (deletedIn[path] ||= []).push(session);
  const rows = (files, area, session = null) => (files || []).filter((file) => !gone(file))
    .map((file) => ({ ...file, area, session, deletedIn: (area === 'context' && deletedIn[file.path]) || [] }));
  return [
    ...rows(tree.context && tree.context.files, 'context'),
    ...(tree.drafts || []).flatMap((draft) => rows(draft.files, 'draft', draft.session)),
    ...rows(tree.wiki && tree.wiki.files, 'wiki'),
  ];
});

const key = ({ area, session, path }) => `${area}/${session || ''}/${path}`;
const byKey = once((docs) => new Map(docs.map((doc) => [key(doc), doc])));
export const findDocument = (docs, wanted) => byKey(docs).get(key(wanted)) || null;

/** The page to open first: a README or overview, else the first text, merged before draft. */
function first(docs) {
  const depth = (doc) => doc.path.split('/').length;
  const text = docs.filter((doc) => !isImage(doc.path));
  const least = Math.min(...text.map(depth));
  const top = text.filter((doc) => depth(doc) === least);
  return ['workspace.md', 'readme.md', 'home.md', 'index.md']
    .map((name) => top.find((doc) => doc.path.toLowerCase().split('/').pop() === name)).find(Boolean) || top[0] || docs[0] || null;
}

/** The document a route shows; null when there is none. */
export function chosenDocument(tree, route) {
  const docs = documents(tree);
  if (route.doc) return findDocument(docs, route.doc);
  if (route.repository) {
    const own = docs.filter((doc) => doc.area !== 'wiki' && doc.path.startsWith(`repos/${route.repository}/`));
    return first(own.filter((doc) => doc.area === 'context')) || first(own);
  }
  const shared = docs.filter((doc) => doc.area === 'context');
  return first(shared.filter((doc) => !REPOSITORY_RE.test(doc.path))) || first(docs.filter((doc) => doc.area === 'wiki')) || first(docs);
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** 'a/./b/../c' as 'a/c'; null when it leaves the workspace. */
function normalize(path) {
  const out = [];
  for (const part of path.split('/')) {
    if (part === '..') { if (!out.length) return null; out.pop(); } else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

/** `path` below the folder `base`, or null when it is outside. */
const below = (base, path) => (path === base ? '' : base && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : null);

/**
 * Where a link in `from` leads:
 *   { external: url }              a web or mail address, for a new tab
 *   { doc, heading }               another document (or this one) in the view
 *   null                           anything else: shown as text, never as a link
 * A link in a draft leads to the draft of the target when that session has one.
 */
export function resolveLink(tree, from, target) {
  const value = String(target || '').trim();
  if (/^(?:https?:\/\/[^/]|mailto:)/i.test(value)) return { external: value };
  if (!value || /^[a-z][a-z0-9+.-]*:/i.test(value) || /^[\\/]{2}/.test(value) || value.includes('\\')) return null;
  const [, rawPath, rawHeading] = /^([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/s.exec(value) || [null, '', ''];
  const heading = rawHeading ? decode(rawHeading) : null;
  if (!rawPath) return heading ? { doc: from, heading } : null;
  const base = from.area === 'wiki' ? tree.wiki.path : tree.context.path;
  const folder = `${base}/${from.path}`.split('/').slice(0, -1).join('/');
  const wanted = decode(rawPath);
  const path = normalize(wanted.startsWith('/') ? wanted : `${folder}/${wanted}`);
  if (path === null) return null;
  const docs = documents(tree);
  for (const candidate of [path, `${path}.md`, path ? `${path}/README.md` : 'README.md']) {
    const context = below(tree.context.path, candidate);
    const wiki = below(tree.wiki.path, candidate);
    const doc = (from.session && context && findDocument(docs, { area: 'draft', session: from.session, path: context }))
      || (context && findDocument(docs, { area: 'context', path: context }))
      || (wiki && findDocument(docs, { area: 'wiki', path: wiki }));
    if (doc) return { doc, heading };
  }
  return null;
}

export const docHref = (workspace, doc, heading = null) => href.doc(workspace, doc, heading);

/** GitHub's anchor for a heading's text. */
export const slug = (text) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
