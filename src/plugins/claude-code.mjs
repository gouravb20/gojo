import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { maskTextUrls } from '../core/git.mjs';
import { isWithin, realpathLoose } from '../core/paths.mjs';

export const GOJO_PLUGIN_ID = 'gojo@gojo';

/** A short diagnostic without terminal controls, URL credentials or tokens. */
export function claudeDiagnostic(value, fallback = 'claude plugin list failed') {
  const text = maskTextUrls(String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, '<redacted>')
    .replace(/\s+/g, ' ').trim();
  return (text || fallback).slice(0, 240);
}

/**
 * Read installed plugins through Claude Code's public CLI only. An absent
 * executable is not an error; an installed CLI that cannot answer is.
 * `spawn` is injectable for offline tests.
 */
export function readClaudePlugins({ cwd = process.cwd(), spawn = spawnSync } = {}) {
  const result = spawn('claude', ['plugin', 'list', '--json'], {
    cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (result?.error?.code === 'ENOENT') return { available: false, rows: [], error: null };
  if (result?.error) return { available: true, rows: [], error: claudeDiagnostic(result.error.message) };
  if (result?.status !== 0) {
    const detail = result?.stderr || result?.stdout || `exit ${result?.status ?? 'unknown'}`;
    return { available: true, rows: [], error: claudeDiagnostic(detail) };
  }
  try {
    const value = JSON.parse(result.stdout || '');
    if (!Array.isArray(value)) return { available: true, rows: [], error: 'claude plugin list --json did not return an array' };
    return { available: true, rows: value, error: null };
  } catch {
    // Do not echo malformed stdout: it could contain unrelated plugin metadata.
    return { available: true, rows: [], error: 'claude plugin list --json returned invalid JSON' };
  }
}

const SCOPES = new Set(['user', 'project', 'local']);
const cache = new Map();

/** true, false, or an error string when Claude's row cannot be applied safely. */
function applicability(row, cwd) {
  if (!SCOPES.has(row.scope)) return `enabled ${GOJO_PLUGIN_ID} has unrecognized scope ${JSON.stringify(row.scope)}`;
  if (row.scope === 'user') return true;
  if (typeof row.projectPath !== 'string' || !path.isAbsolute(row.projectPath)) {
    return `enabled ${row.scope}-scope ${GOJO_PLUGIN_ID} has no absolute projectPath`;
  }
  try { return isWithin(realpathLoose(row.projectPath), realpathLoose(cwd)); }
  catch (error) { return `could not compare ${GOJO_PLUGIN_ID} projectPath: ${claudeDiagnostic(error?.message)}`; }
}

function detectUncached({ cwd, spawn, readPlugins }) {
  let listed;
  try { listed = readPlugins({ cwd, spawn }); }
  catch (error) { return { available: true, enabled: false, error: claudeDiagnostic(error?.message) }; }
  if (!listed.available) return { available: false, enabled: false, error: null };
  if (listed.error) return { available: true, enabled: false, error: claudeDiagnostic(listed.error) };
  let ambiguity = null;
  for (const row of listed.rows) {
    if (row?.id !== GOJO_PLUGIN_ID || row.enabled !== true) continue;
    const applies = applicability(row, cwd);
    if (applies === true) return { available: true, enabled: true, error: null };
    if (typeof applies === 'string') ambiguity ||= applies;
  }
  return { available: true, enabled: false, error: ambiguity };
}

/** { available, enabled, error } for the official gojo plugin at cwd.
 * `spawn` and `readPlugins` are injectable for offline tests. Default calls
 * are cached once per process and real cwd.
 */
export function detectGojoPlugin({ cwd = process.cwd(), spawn = spawnSync, readPlugins = readClaudePlugins } = {}) {
  const injected = spawn !== spawnSync || readPlugins !== readClaudePlugins;
  if (injected) return detectUncached({ cwd, spawn, readPlugins });
  let key;
  try { key = realpathLoose(cwd); } catch { key = path.resolve(cwd); }
  if (!cache.has(key)) cache.set(key, detectUncached({ cwd, spawn, readPlugins }));
  return cache.get(key);
}

/** Test helper: forget cached default CLI answers. */
export function clearGojoPluginCache() { cache.clear(); }
