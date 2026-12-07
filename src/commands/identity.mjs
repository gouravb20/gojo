import { workspaceDir } from '../core/workspace.mjs';
import { rawDomain } from '../domain/store.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { usernameOverride, usernameSource } from '../core/settings.mjs';
import { note, say } from '../cli/output.mjs';
export function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  const domain = rawDomain(ws) || {};
  const identity = workspaceIdentity(domain, { username: usernameOverride(opts) });
  say(`user:     ${identity.username}`);
  note(`os:       ${identity.os}`);
  note(`source:   ${usernameSource(opts)}`);
  note(`team:     ${identity.teamName || '(not configured; use gojo branch --team <teamName>)'}`);
  note(`common:   ${identity.commonBranch || '(not configured)'}`);
  note(`user:     ${identity.userBranch || '(not configured)'}`);
}
