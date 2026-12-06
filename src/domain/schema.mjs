// domain.json structural validation: the stdlib subset of JSON Schema that
// domain.schema.json uses. An unknown keyword is a packaging error, so a
// schema change can never be silently unenforced.
import fs from 'node:fs';
import path from 'node:path';
import { HERE } from '../core/env.mjs';
import { readJsonStrict } from '../core/files.mjs';
import { fail } from '../cli/output.mjs';

// Supports exactly the keywords domain.schema.json uses; an unknown keyword is
// a packaging error, so a schema change can never be silently unenforced.
export const SCHEMA_ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'default', '$comment', 'examples', '$defs']);

export const SCHEMA_KEYWORDS = new Set(['type', 'const', 'enum', 'pattern', 'minLength', 'required', 'properties',
  'additionalProperties', 'items', 'anyOf', 'allOf', 'if', 'then', 'else', '$ref']);

export function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

export function schemaErrors(value, schema, root, at = '') {
  const errors = [];
  const where = at || '/';
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.has(key) && !SCHEMA_ANNOTATIONS.has(key)) throw new Error(`domain.schema.json uses unsupported keyword '${key}' at ${where}`);
  }
  if (schema.$ref) {
    if (!schema.$ref.startsWith('#/')) throw new Error(`domain.schema.json: unsupported $ref ${schema.$ref}`);
    const target = schema.$ref.slice(2).split('/').reduce((node, part) => node?.[part], root);
    if (!target) throw new Error(`domain.schema.json: unresolved $ref ${schema.$ref}`);
    errors.push(...schemaErrors(value, target, root, at));
  }
  const type = jsonType(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => t === type || (t === 'number' && type === 'integer'));
    if (!ok) { errors.push(`${where}: must be ${types.join(' or ')}`); return errors; }
  }
  if (schema.const !== undefined && JSON.stringify(value) !== JSON.stringify(schema.const)) errors.push(`${where}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(value))) {
    errors.push(`${where}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  }
  if (type === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${where}: must not be empty`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${where}: ${JSON.stringify(value)} does not match ${schema.pattern}`);
  }
  if (type === 'object') {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(`${where}: missing required property '${key}'`);
    const props = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      const childAt = `${at}/${key}`;
      if (Object.hasOwn(props, key)) errors.push(...schemaErrors(child, props[key], root, childAt));
      else if (schema.additionalProperties === false) errors.push(`${where}: unexpected property '${key}'`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(...schemaErrors(child, schema.additionalProperties, root, childAt));
      }
    }
  }
  if (type === 'array' && schema.items) value.forEach((item, i) => errors.push(...schemaErrors(item, schema.items, root, `${at}/${i}`)));
  if (schema.anyOf) {
    const branches = schema.anyOf.map((s) => schemaErrors(value, s, root, at));
    if (!branches.some((b) => !b.length)) errors.push(...branches.reduce((a, b) => (b.length < a.length ? b : a)));
  }
  for (const s of schema.allOf || []) errors.push(...schemaErrors(value, s, root, at));
  if (schema.if) {
    const branch = schemaErrors(value, schema.if, root, at).length ? schema.else : schema.then;
    if (branch) errors.push(...schemaErrors(value, branch, root, at));
  }
  return errors;
}

export let domainSchemaCache = null;

export function domainSchemaProblems(doc) {
  if (!domainSchemaCache) {
    const file = path.join(HERE, 'domain.schema.json');
    domainSchemaCache = readJsonStrict(file, null) || fail(`packaged ${file} is missing; reinstall gojo`);
  }
  try { return schemaErrors(doc, domainSchemaCache, domainSchemaCache); }
  catch (e) { return fail(e.message); }
}
