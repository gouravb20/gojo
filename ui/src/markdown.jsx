// Markdown as React elements, from the tokens of workers/markdown.js. Agents and
// teammates write these files, so nothing in them becomes markup: raw HTML is shown as
// the text it is, links go through resolveLink, and only images from the docs are loaded.
import { Fragment, useEffect, useMemo, useState } from 'react';
import { askWorker } from './workers.js';
import { isImage, slug } from './doc-paths.js';

const MAX_DEPTH = 40;   // deeper nesting is shown as source, so no document can exhaust the stack

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '\u00a9', reg: '\u00ae', trade: '\u2122',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', bull: '\u2022', middot: '\u00b7', times: '\u00d7', deg: '\u00b0',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193', harr: '\u2194', rArr: '\u21d2', le: '\u2264', ge: '\u2265', ne: '\u2260',
  plusmn: '\u00b1', laquo: '\u00ab', raquo: '\u00bb', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', euro: '\u20ac', check: '\u2713',
};

/** Character references as characters (&amp; is &); an unknown one stays as written. */
export const decodeEntities = (text) => String(text).replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));/g, (all, dec, hex, name) => {
  if (name) return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all;
  const code = dec ? Number(dec) : parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
});

/** The text of inline tokens, for anchors and alternative texts. */
const plain = (tokens, depth = 0) => (depth > MAX_DEPTH ? [] : tokens || []).map((t) => (t.tokens ? plain(t.tokens, depth + 1) : t.type === 'html' ? '' : t.type === 'codespan' ? t.text : decodeEntities(t.text || ''))).join('');

/** heading token -> its anchor; a repeated one gets -1, -2, as on GitHub. */
export function headingAnchors(tokens) {
  const used = new Map();
  const anchors = new Map();
  for (const token of tokens) {
    if (token.type !== 'heading') continue;
    const base = slug(plain(token.tokens));
    const n = used.get(base) || 0;
    used.set(base, n + 1);
    anchors.set(token, n ? `${base}-${n}` : base);
  }
  return anchors;
}

/** The DOM id of an anchor: prefixed, so a document cannot take an id of the page. */
export const anchorId = (anchor) => `doc-${anchor}`;

const isComment = (text) => /^\s*<!--[\s\S]*-->\s*$/.test(text);

function Link({ token, view, children }) {
  const to = view.resolve(decodeEntities(token.href));
  if (!to) return <span className="dead-link" title="This link leads outside the docs">{children}</span>;
  if (to.external) return <a href={to.external} target="_blank" rel="noopener noreferrer">{children}</a>;
  return <a href={view.href(to.doc, to.heading)}>{children}</a>;
}

/**
 * An image of the docs. The gateway refuses one that would take the browser too long
 * to draw; then, or when it is broken, its place shows why, and a link to the file.
 */
export function Picture({ src, alt, lazy, problem }) {
  const [why, setWhy] = useState(problem);
  if (why) return <span className="alert alert-warn">This image is not drawn: {why}. <a href={`${src}?download`} download>Download {alt || 'it'}</a></span>;
  const explain = () => fetch(src).then((r) => (r.ok ? {} : r.json()))
    .then(({ error }) => setWhy(error ? error.message : 'the browser cannot read it'), () => setWhy('the gateway does not answer'));
  return <img src={src} alt={alt} loading={lazy ? 'lazy' : undefined} onError={explain} />;
}

function Image({ token, view }) {
  const alt = decodeEntities(token.text || '');
  const to = view.resolve(decodeEntities(token.href));
  if (to && to.doc && isImage(to.doc.path)) return <Picture key={view.file(to.doc)} src={view.file(to.doc)} alt={alt} lazy />;
  // never loaded from elsewhere: a remote image would tell its server who reads what
  if (to && to.external) return <a href={to.external} target="_blank" rel="noopener noreferrer">{alt || 'image'} (image)</a>;
  return <span className="dead-link" title="This image is not in the docs">{alt || 'image'} (image not found)</span>;
}

function inline(tokens, view, depth) {
  return (tokens || []).map((token, i) => <Fragment key={i}>{inlineToken(token, view, depth + 1)}</Fragment>);
}

function inlineToken(token, view, depth) {
  if (depth > MAX_DEPTH) return token.raw;
  const inner = () => inline(token.tokens, view, depth);
  switch (token.type) {
    case 'text': return token.tokens ? inner() : token.escaped ? token.text : decodeEntities(token.text);
    case 'escape': return token.text;
    case 'strong': return <strong>{inner()}</strong>;
    case 'em': return <em>{inner()}</em>;
    case 'del': return <del>{inner()}</del>;
    case 'codespan': return <code>{token.text}</code>;
    case 'br': return <br />;
    case 'link': return <Link token={token} view={view}>{inner()}</Link>;
    case 'image': return <Image token={token} view={view} />;
    case 'checkbox': return <input type="checkbox" checked={token.checked} disabled readOnly aria-label={token.checked ? 'done' : 'not done'} />;
    // <br> is how a table cell breaks a line: the page's own line break, not the document's tag
    case 'html': return /^<br\s*\/?>$/i.test(token.text.trim()) ? <br /> : isComment(token.text) ? null : token.text;
    default: return token.raw;
  }
}

function Table({ token, view, depth }) {
  const cell = (c, i, Tag, props) => <Tag key={i} {...props} className={token.align[i] ? `align-${token.align[i]}` : undefined}>{inline(c.tokens, view, depth)}</Tag>;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{token.header.map((c, i) => cell(c, i, 'th', { scope: 'col' }))}</tr></thead>
        <tbody>{token.rows.map((row, n) => <tr key={n}>{row.map((c, i) => cell(c, i, 'td'))}</tr>)}</tbody>
      </table>
    </div>
  );
}

function blocks(tokens, view, depth) {
  return (tokens || []).map((token, i) => <Fragment key={i}>{blockToken(token, view, depth + 1)}</Fragment>);
}

function blockToken(token, view, depth) {
  if (depth > MAX_DEPTH) return <pre><code>{token.raw}</code></pre>;
  switch (token.type) {
    case 'space': case 'def': return null;
    case 'hr': return <hr />;
    case 'heading': {
      const Tag = `h${token.depth}`;
      const anchor = view.anchors.get(token);
      return <Tag id={anchor ? anchorId(anchor) : undefined}>{inline(token.tokens, view, depth)}</Tag>;
    }
    case 'paragraph': return <p>{inline(token.tokens, view, depth)}</p>;
    case 'code':
      return /^mermaid\b/i.test(token.lang || '') ? <Diagram source={token.text} /> : <pre tabIndex={0}><code>{token.text}</code></pre>;
    case 'blockquote': return <blockquote>{blocks(token.tokens, view, depth)}</blockquote>;
    case 'list': {
      const items = token.items.map((item, i) => <li key={i} className={item.task ? 'task' : undefined}>{blocks(item.tokens, view, depth)}</li>);
      return token.ordered ? <ol start={Number(token.start) || undefined}>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table': return <Table token={token} view={view} depth={depth} />;
    case 'html': return isComment(token.text) ? null : <pre className="raw-html"><code>{token.text.trimEnd()}</code></pre>;
    default: return inlineToken(token, view, depth);
  }
}

/** @param {{ tokens: object[], view: { resolve: Function, href: Function, file: Function } }} props */
export function Markdown({ tokens, view }) {
  const anchors = useMemo(() => headingAnchors(tokens), [tokens]);
  return <>{blocks(tokens, { ...view, anchors }, 0)}</>;
}

function useDark() {
  const query = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const [dark, setDark] = useState(Boolean(query && query.matches));
  useEffect(() => {
    if (!query) return undefined;
    const onChange = (event) => setDark(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return dark;
}

/** What a rendered (or refused) diagram shows; the source is always at hand, also for screen readers. */
export function DiagramView({ source, image, error }) {
  return (
    <figure className="diagram">
      {error ? <p className="alert alert-warn" role="status">This Mermaid diagram could not be drawn: {error}</p>
        : image ? <div className="diagram-scroll"><img src={image.src} width={image.width} height={image.height} alt="Mermaid diagram; its source follows" /></div>
          : <p className="loading" role="status">Drawing the diagram…</p>}
      <details open={error ? true : undefined}>
        <summary>Diagram source</summary>
        <pre tabIndex={0}><code>{source}</code></pre>
      </details>
    </figure>
  );
}

export function Diagram({ source }) {
  const dark = useDark();
  const [state, setState] = useState({ image: null, error: null });
  useEffect(() => {
    let live = true;
    askWorker('mermaid', { text: source, dark }, () => live).then(({ svg, width, height }) => {
      const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      if (live) setState({ image: { src, width: Math.ceil(width), height: Math.ceil(height) }, error: null });
    }).catch((error) => { if (live) setState({ image: null, error: error.message.split('\n')[0] }); });
    return () => { live = false; };
  }, [source, dark]);
  return <DiagramView source={source} image={state.image} error={state.error} />;
}
