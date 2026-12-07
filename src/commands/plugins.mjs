import path from 'node:path';
import fs from 'node:fs';
import { pluginConfig } from '../domain/plugin-config.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { claudeConfigDir, claudeSkillsDir, preparePlugins } from '../plugins/stage.mjs';
import { workspaceDir } from '../core/workspace.mjs';
import { rawDomain, readDomainLock } from '../domain/store.mjs';
import { loadDomain } from '../domain/load.mjs';
import { lockIdentityProblems } from '../domain/lock.mjs';
import { gateWorkspaceTrust } from '../services/trust-gate.mjs';
import { syncPlugins } from '../services/sync.mjs';
export async function run(opts) {
  const sub = opts.positionals[0] || 'status';
  const plugins = pluginConfig().plugins || [];
  if (sub === 'status' || sub === 'list') {
    say(`mandatory plugins (${plugins.length})`);
    for (const p of plugins) {
      const dir = path.join(claudeSkillsDir(), p.name);
      note(`${fs.existsSync(path.join(dir, 'SKILL.md')) ? 'ok  ' : '--  '}${p.name.padEnd(26)} ${dir}`);
    }
    note(`claude config: ${claudeConfigDir()}`);
    return;
  }
  if (sub === 'sync') {
    const ws = workspaceDir();
    let lock = null;
    if (rawDomain(ws)) {
      const domain = loadDomain(ws);
      lock = readDomainLock(ws, false);
      if (lock) {
        const problems = lockIdentityProblems(ws, domain, lock);
        if (problems.length) fail(`domain lock is stale:\n  - ${problems.join('\n  - ')}`);
      }
    }
    const prepared = preparePlugins({ ws, lock });
    await gateWorkspaceTrust(ws, opts);
    return syncPlugins({ ws, prepared });
  }
  return fail(`unknown plugins subcommand: ${sub} (status|sync)`);
}
