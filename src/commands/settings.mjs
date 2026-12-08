import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gojoSettingsFile, readGojoSettings, rememberUsername, updateGojoSettings } from '../core/settings.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { resolveWorkspace, sourceLabel } from '../core/workspace.mjs';
import { workspaceEntries } from '../workspaces.mjs';
import { currentUsername, platformName } from '../identity.mjs';
import { setDefaultProfile, setDefaultWorkspace } from '../domain/workspaces.mjs';
export function run(opts) {
  const sub = opts.positionals[0] || 'show';
  if (sub === 'show') {
    const settings = readGojoSettings();
    say(`settings: ${gojoSettingsFile()}`);
    note(`defaultGojoHome: ${settings.defaultGojoHome || '(not set; ~/gojo)'}  (where gojo clone and gojo new put workspaces)`);
    note(`defaultProfile: ${settings.defaultProfile || '(not set)'}`);
    note('defaultProfile is used only when scaffolding a new domain');
    const active = resolveWorkspace();
    note(`workspace: ${settings.workspace || '(not set)'}  (active: ${active.dir})`);
    note(`active: ${active.dir} (${sourceLabel(active)})`);
    note(`workspaces: ${workspaceEntries(settings).length} registered (gojo workspaces list)`);
    note(`username: ${settings.username || `(detected: ${currentUsername()})`}  (branch <user>/${platformName()})`);
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'workspace') {
    const dir = opts.positionals[2];
    if (!dir) fail('usage: gojo settings set workspace <path>');
    setDefaultWorkspace(path.resolve(dir), { name: path.basename(path.resolve(dir)) });
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'username') {
    const name = opts.positionals[2];
    if (!name) fail('usage: gojo settings set username <name>');
    const username = rememberUsername(name);
    note(`username=${username} (${gojoSettingsFile()}); branches will use ${username}/${platformName()}`);
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'defaultGojoHome') {
    const raw = opts.positionals[2];
    if (!raw) fail('usage: gojo settings set defaultGojoHome <dir>');
    const dir = path.resolve(raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw);
    if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) fail(`${dir} exists and is not a directory`);
    updateGojoSettings((settings) => ({ ...settings, defaultGojoHome: dir }));
    note(`defaultGojoHome=${dir} (${gojoSettingsFile()}); gojo clone and gojo new put workspaces there`);
    return;
  }
  if (sub === 'set' && opts.positionals[1] === 'defaultProfile') {
    const name = opts.positionals[2];
    if (!name) fail('usage: gojo settings set defaultProfile <name>');
    setDefaultProfile(name);
    note(`defaultProfile=${name} (${gojoSettingsFile()})`);
    return;
  }
  return fail('usage: gojo settings [show] | gojo settings set defaultGojoHome <dir> | gojo settings set defaultProfile <name> | gojo settings set username <name> | gojo settings set workspace <path>');
}
