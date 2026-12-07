import { fail } from '../cli/output.mjs';
import { spawnSync } from 'node:child_process';
import { secretEnv } from '../core/secrets.mjs';
import { workspaceDir } from '../core/workspace.mjs';
export function run(opts) {
  const argv = opts.positionals;
  if (!argv.length) fail('usage: gojo run <command> [args...]  (runs with ~/.gojo.json in the environment)');
  const r = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', env: secretEnv(), cwd: workspaceDir() });
  process.exit(r.status === null ? 1 : r.status);
}
