// Optional features of the one host gateway, chosen per machine rather than per
// workspace: <state>/mcp/features.json, {"artifacts": "enabled"|"disabled"}.
//
// No file (or no key) is the default and keeps the earlier behaviour: a full
// gateway (one with MCP routes) mounts the workspace's artifacts folder when
// there is one, and nothing starts a gateway for artifacts alone.
//   enabled   written by `gojo artifacts up`: also keeps an artifacts-only
//             gateway (no MCP routes, no credentials) running when the
//             workspace selects no MCP route
//   disabled  written by `gojo artifacts down`: never mount artifacts
// The console has no preference here: it rides on whichever gateway runs.
import path from 'node:path';
import { readJson, writeJson } from '../core/files.mjs';
import { gatewayRunDir } from './gateway.mjs';

export const featuresFile = () => path.join(gatewayRunDir(), 'features.json');

export const ARTIFACTS_PREFERENCES = Object.freeze(['enabled', 'disabled']);

export function readFeatures() {
  const doc = readJson(featuresFile(), {});
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}

/** 'enabled', 'disabled', or 'default' when nothing was chosen on this machine. */
export function artifactsPreference() {
  const value = readFeatures().artifacts;
  return ARTIFACTS_PREFERENCES.includes(value) ? value : 'default';
}

export function setArtifactsPreference(value) {
  if (!ARTIFACTS_PREFERENCES.includes(value)) throw new Error(`invalid artifacts preference: ${value}`);
  writeJson(featuresFile(), { ...readFeatures(), artifacts: value }, false, { mode: 0o600 });
  return value;
}
