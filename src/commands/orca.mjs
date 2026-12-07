import fs from 'node:fs';
import os from 'node:os';
import { installOrca, orcaCli, orcaLogFile, orcaPidFile, orcaVersion, readPid } from '../host/orca.mjs';
import { fail, note, say } from '../cli/output.mjs';
import { cfg } from '../core/env.mjs';
import { spawn } from 'node:child_process';
import { workspaceDir } from '../core/workspace.mjs';
export function cmdOrcaStart() {
  const cli = orcaCli();
  if (!cli) fail('orca CLI not found — run `gojo orca install` first');
  const existing = readPid(orcaPidFile());
  if (existing) fail(`orca serve already running (pid ${existing}); use \`gojo orca stop\` first`);
  const port = cfg('GOJO_ORCA_PORT', '6768');
  const log = orcaLogFile();
  const out = fs.openSync(log, 'a');
  const child = spawn(cli, ['serve', '--port', String(port), '--pairing-address', '127.0.0.1'], {
    cwd: fs.existsSync(workspaceDir()) ? workspaceDir() : os.homedir(),
    detached: true, stdio: ['ignore', out, out], env: process.env });
  child.unref();
  fs.writeFileSync(orcaPidFile(), String(child.pid));
  fs.closeSync(out);
  say(`orca serve started (pid ${child.pid})`);
  note(`port:   ${port} (loopback)`);
  note(`log:    ${log}`);
  note(`pairing: watch the log for the access link — it is a secret`);
}

export function cmdOrcaStop() {
  const pid = readPid(orcaPidFile());
  if (!pid) { note('orca serve is not running (no live pidfile)'); fs.rmSync(orcaPidFile(), { force: true }); return; }
  process.kill(pid, 'SIGTERM');
  fs.rmSync(orcaPidFile(), { force: true });
  say(`sent SIGTERM to orca serve (pid ${pid})`);
}

export function cmdOrcaStatus() {
  const pid = readPid(orcaPidFile());
  const port = cfg('GOJO_ORCA_PORT', '6768');
  say(`orca cli: ${orcaCli() || `not installed (pinned release ${orcaVersion()})`}`);
  say(`serve:    ${pid ? `running (pid ${pid})` : 'not running'}`);
  note(`port ${port}, log ${orcaLogFile()}`);
}

export function run(opts) {
  const sub = opts.positionals[0];
  if (sub === 'install') return installOrca();
  if (sub === 'start') return cmdOrcaStart();
  if (sub === 'stop') return cmdOrcaStop();
  if (sub === 'status' || !sub) return cmdOrcaStatus();
  return fail(`unknown orca subcommand: ${sub} (install|start|stop|status)`);
}
