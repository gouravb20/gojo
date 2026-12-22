// The Azure DevOps extension of the az CLI.
//
// gojo finish opens and updates pull requests with `az repos pr` and gojo start
// reads work item titles with `az boards`; both live in the azure-devops
// extension, which a fresh az does not have. doctor reports it and setup (and
// the one question of gojo clone) offers to install it. Only a workspace that
// declares an Azure DevOps repository needs it, and only when az is installed.
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/tools.mjs';
import { azureProjectOf } from '../tasks/record.mjs';
import { repositoryEntries, normalizeRepo } from '../domain/load.mjs';

export const AZ_EXTENSION = 'azure-devops';
export const AZ_EXTENSION_INSTALL = ['az', 'extension', 'add', '--name', AZ_EXTENSION, '--yes'];
export const AZ_EXTENSION_COMMAND = AZ_EXTENSION_INSTALL.join(' ');

/** Whether the workspace declares a repository on Azure DevOps. */
export function usesAzureDevops(domain) {
  try {
    return repositoryEntries(domain || {}).map(normalizeRepo).some((item) => item?.repo && azureProjectOf(String(item.repo)));
  } catch { return false; }
}

/** 'missing' when az is installed without the extension, 'present', or 'no-az' (nothing to check). */
export function azExtensionState({ spawn = spawnSync, find = findOnPath } = {}) {
  if (!find('az')) return 'no-az';
  // Never let az install anything while it is only being asked.
  const result = spawn('az', ['extension', 'show', '--name', AZ_EXTENSION, '--query', 'version', '--output', 'tsv'], {
    encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, AZURE_EXTENSION_USE_DYNAMIC_INSTALL: 'no', AZURE_CORE_ONLY_SHOW_ERRORS: 'true' },
  });
  return !result.error && result.status === 0 ? 'present' : 'missing';
}

/** True when the workspace needs the extension and az lacks it. */
export const needsAzExtension = (domain, options) => usesAzureDevops(domain) && azExtensionState(options) === 'missing';

/** Install it with the fixed command; returns whether az now has it. */
export function installAzExtension({ spawn = spawnSync } = {}) {
  const result = spawn(AZ_EXTENSION_INSTALL[0], AZ_EXTENSION_INSTALL.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], timeout: 300000 });
  return !result.error && result.status === 0;
}
