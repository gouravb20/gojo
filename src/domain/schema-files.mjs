// The workspace's copies of domain.schema.json and domain.lock.schema.json.
//
// The engine always validates against the schema bundled with the installed
// gojo, so these copies exist for editors and CI that read the workspace alone.
// gojo owns them: `gojo sync` refreshes a copy that differs from the bundled
// one. Teammates may run different gojo versions, so a refreshed copy carries a
// `$comment` naming the gojo that wrote it, and a gojo older than that leaves
// the file alone instead of undoing a newer one.
import fs from 'node:fs';
import path from 'node:path';
import { HERE, VERSION } from '../core/env.mjs';
import { DOMAIN_LOCK_SCHEMA_FILE, jsonSha256 } from './store.mjs';

export const DOMAIN_SCHEMA_FILES = ['domain.schema.json', DOMAIN_LOCK_SCHEMA_FILE];
const STAMP = /^written by gojo (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Compare two semantic versions; a pre-release sorts before its release. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(v));
    return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' } : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i += 1) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

const readSchema = (file) => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};
const withoutStamp = (schema) => {
  const { $comment, ...rest } = schema;
  return typeof $comment === 'string' && STAMP.test($comment) ? rest : schema;
};
const stampOf = (schema) => STAMP.exec(typeof schema?.$comment === 'string' ? schema.$comment : '')?.[1] || null;

/** The bundled schema with the writing gojo's version recorded right after `$id`. */
function stamped(bundled) {
  const out = {};
  for (const [key, value] of Object.entries(withoutStamp(bundled))) {
    out[key] = value;
    if (key === '$id') out.$comment = `written by gojo ${VERSION}`;
  }
  if (!out.$comment) out.$comment = `written by gojo ${VERSION}`;
  return out;
}

/**
 * missing  - no copy in the workspace
 * current  - same content as the bundled schema (a version stamp is ignored)
 * stale    - different, and not written by a newer gojo
 * newer    - different, written by a gojo newer than this one; never overwritten
 */
export function schemaFileState(ws, name) {
  const dest = path.join(ws, name);
  if (!fs.existsSync(dest)) return { name, state: 'missing', writtenBy: null };
  const bundled = readSchema(path.join(HERE, name));
  const existing = readSchema(dest);
  if (!bundled) return { name, state: 'current', writtenBy: null };
  if (existing && jsonSha256(withoutStamp(existing)) === jsonSha256(withoutStamp(bundled))) {
    return { name, state: 'current', writtenBy: stampOf(existing) };
  }
  const writtenBy = stampOf(existing);
  return { name, state: writtenBy && compareVersions(writtenBy, VERSION) > 0 ? 'newer' : 'stale', writtenBy };
}

/**
 * Create missing copies and, unless `refresh` is false (a frozen sync never
 * rewrites committed files), refresh stale ones. Returns what was written.
 */
export function ensureDomainSchemas(ws, { refresh = true } = {}) {
  const written = [];
  for (const name of DOMAIN_SCHEMA_FILES) {
    const { state } = schemaFileState(ws, name);
    if (state === 'current' || state === 'newer' || (state === 'stale' && !refresh)) continue;
    const bundled = readSchema(path.join(HERE, name));
    if (!bundled) continue;
    fs.writeFileSync(path.join(ws, name), `${JSON.stringify(stamped(bundled), null, 2)}\n`);
    written.push({ name, action: state === 'missing' ? 'created' : 'refreshed' });
  }
  return written;
}

/** Doctor rows: [ok, text] pairs, plus a hint when a copy needs attention. */
export function schemaDoctorRows(ws) {
  return DOMAIN_SCHEMA_FILES.map((name) => {
    const { state, writtenBy } = schemaFileState(ws, name);
    if (state === 'current') return { name, ok: true, text: `${name} matches this gojo` };
    if (state === 'newer') return { name, ok: true, text: `${name} was written by gojo ${writtenBy}, newer than this gojo ${VERSION}; update gojo` };
    return {
      name,
      ok: false,
      text: state === 'missing'
        ? `${name} is missing; run gojo sync to restore it`
        : `${name} is out of date for gojo ${VERSION}${writtenBy ? ` (written by ${writtenBy})` : ''}; run gojo sync to refresh it, then commit it`,
    };
  });
}
