// Output hygiene for the console bridge. Everything `gojo console api` prints
// passes through here: terminal escapes are removed, URLs lose their userinfo
// and query values (maskTextUrls), and every credential value this machine
// knows is replaced, so a value that leaks into a Git error, a doctor row or a
// path never reaches the browser.
//
// Known values: the local credential store (readSecrets(), the only reader of
// ~/.gojo.json; GOJO_SECRETS_FILE points it elsewhere) and the gateway token.
// An unreadable store fails closed: the caller emits nothing.
import { readSecrets } from '../core/secrets.mjs';
import { maskTextUrls } from '../core/git.mjs';
import { gatewayToken } from '../mcp/control.mjs';

export const REDACTED = '<redacted>';

/** Values shorter than this are not scrubbed: "1" or "true" would mangle every line without hiding anything. */
export const MIN_SECRET_LENGTH = 4;

/** Longest line kept from a child process; three steps of 500 lines stay far below the engine's stdout cap. */
export const MAX_LINE = 1000;

// CSI (ESC [ ... final), OSC (ESC ] ... BEL or ESC \), and two-byte escapes.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// Every other C0 control except tab, and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

/**
 * The secret values to scrub, longest first, so a value that contains another
 * is replaced whole. `extra`: values not (yet) in the store, such as the ones a
 * console write is about to store. Throws (UserError) when the store is invalid.
 */
export function secretValues({ secrets = readSecrets(), token = gatewayToken(), extra = [] } = {}) {
  const values = [...Object.values(secrets || {}), token, ...extra];
  return [...new Set(values.filter((v) => typeof v === 'string' && v.length >= MIN_SECRET_LENGTH))]
    .sort((a, b) => b.length - a.length);
}

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '').replace(CONTROL_RE, '');
}

/** Replace every known secret value in one string. */
export function scrubText(text, secrets) {
  let out = String(text ?? '');
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  return out;
}

/** One string as the browser may see it: no escapes, no secrets, masked URLs. */
export function cleanText(text, secrets, { max = 0 } = {}) {
  let out = maskTextUrls(scrubText(stripAnsi(text), secrets));
  // Masking can never re-introduce a secret, but scrub once more in case a
  // value only became contiguous after the escapes were removed.
  out = scrubText(out, secrets);
  if (max && out.length > max) out = `${out.slice(0, max)}...`;
  return out;
}

/**
 * One line of child output. A carriage return overwrites the line on a
 * terminal (Git progress), so only the last segment is kept.
 */
export function cleanLine(raw, secrets) {
  const segments = String(raw ?? '').split('\r').filter((s) => s.length);
  return cleanText(segments.length ? segments[segments.length - 1] : '', secrets, { max: MAX_LINE }).trimEnd();
}

/**
 * Every string in a JSON-like value, cleaned. Keys are left alone: every
 * document the bridge prints is built by an allowlist serializer with fixed
 * keys. Applied to the value before JSON.stringify, because escaping changes
 * how a secret looks inside the serialized text.
 */
export function cleanDeep(value, secrets) {
  if (typeof value === 'string') return cleanText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => cleanDeep(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanDeep(v, secrets)]));
  }
  return value;
}
