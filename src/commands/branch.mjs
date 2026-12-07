import { workspaceDir } from '../core/workspace.mjs';
import { domainFile, rawDomain } from '../domain/store.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { workspaceIdentity } from '../identity.mjs';
import { updateDomain } from '../host/domain-config.mjs';
import { selectWorkspaceBranch } from '../branches.mjs';
import { gojoSettingsFile, rememberUsername, usernameOverride } from '../core/settings.mjs';
export function run(opts) {
  const ws = opts.workspacePath || workspaceDir();
  let domain = rawDomain(ws) || fail(`${domainFile(ws)} is missing; create the workspace first`);
  if (opts.team) {
    const team = opts.team.trim();
    if (domain.teamName && domain.teamName !== team) fail(`teamName is already '${domain.teamName}' in ${domainFile(ws)}`);
    if (!domain.teamName) {
      // Reuse the identity validator before changing the shared domain file.
      workspaceIdentity({ ...domain, teamName: team });
      domain = updateDomain(ws, (current) => {
        if (current.teamName && current.teamName !== team) fail(`teamName is already '${current.teamName}' in ${domainFile(ws)}`);
        if (current.teamName) return null;
        current.teamName = team;
        return current;
      });
      note(`teamName=${team} recorded in ${domainFile(ws)}`);
    }
  }
  const state = selectWorkspaceBranch(ws, domain, { common: Boolean(opts.common), username: usernameOverride(opts) });
  if (opts.user) note(`username=${rememberUsername(opts.user)} recorded in ${gojoSettingsFile()}`);
  say(`${state.changed ? 'switched to' : 'already on'} ${state.target}`);
  note(`user:     ${state.username}`);
  note(`os:       ${state.os}`);
  note(`common:   ${state.commonBranch}${state.commonExists ? '' : state.commits ? ' (created at HEAD)' : ' (unborn until the first commit)'}`);
  note(`user:     ${state.userBranch}${state.userExists ? '' : state.commits ? '' : ' (unborn until the first commit)'}`);
  if (!state.commits) note('no commit was created; the first commit will materialize the current branch');
}
