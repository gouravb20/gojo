// A task's title, read from its work item when the user did not give one.
//
// Best effort and never fatal: it runs only when az (Azure Boards) or gh (a
// GitHub issue) is installed, already signed in, and answers within a few
// seconds. The reply is data from a remote service: it is cut to one line of
// printable text before gojo stores or prints it. GOJO_TITLE_LOOKUP=0 turns it
// off (it makes a network call on every new task).
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/tools.mjs';

const TIMEOUT_MS = 8000;

/** One printable line of at most 200 characters, or '' when nothing usable is left. */
export function cleanTitle(value) {
  return String(value ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

function run(cmd, args, spawn) {
  const result = spawn(cmd, args, { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, AZURE_CORE_ONLY_SHOW_ERRORS: 'true', AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
  return result?.error || result?.status !== 0 ? '' : cleanTitle(result.stdout);
}

/**
 * The work item's title, or '' when it cannot be read. `workItem` is the
 * {provider, url} gojo records for the id (null for a plain name).
 */
export function lookupWorkItemTitle(workItem, { spawn = spawnSync, env = process.env, find = findOnPath } = {}) {
  if (!workItem?.url || env.GOJO_TITLE_LOOKUP === '0') return '';
  try {
    if (workItem.provider === 'azure-boards') {
      const m = /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_workitems\/edit\/(\d+)$/.exec(workItem.url);
      if (!m || !find('az')) return '';
      const [, org, project, id] = m;
      return run('az', ['boards', 'work-item', 'show', '--id', id, '--organization', `https://dev.azure.com/${org}`, '--project', decodeURIComponent(project),
        '--query', 'fields."System.Title"', '--output', 'tsv'], spawn);
    }
    if (workItem.provider === 'github') {
      const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(workItem.url);
      if (!m || !find('gh')) return '';
      return run('gh', ['issue', 'view', m[2], '--repo', m[1], '--json', 'title', '--jq', '.title'], spawn);
    }
  } catch { /* a lookup is a convenience; the task starts without a title */ }
  return '';
}
