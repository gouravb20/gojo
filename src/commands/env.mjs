import { readSecrets } from '../core/secrets.mjs';
import { note, say, warn } from '../cli/output.mjs';
import { ENV_NAME_RE, secretsFile, shellQuote } from '../core/env.mjs';
export function run(opts) {
  const secrets = readSecrets();
  const names = Object.keys(secrets).sort();
  if (!names.length) { note(`no credentials stored yet (${secretsFile()})`); return; }
  if (!opts.export) {
    say(`${names.length} stored credential(s) in ${secretsFile()}`);
    for (const n of names) note(n);
    note('run `gojo env --export` to emit export lines for: eval "$(gojo env --export)"');
    return;
  }
  // Explicitly requested: values go to stdout, warning to stderr.
  process.stderr.write('warning: printing secrets to stdout; use only inside eval\n');
  for (const n of names) {
    // A key that is not a shell identifier would turn `eval` into command injection.
    if (!ENV_NAME_RE.test(n)) { warn(`skipped ${JSON.stringify(n)}: not a valid environment variable name`); process.exitCode = 1; continue; }
    process.stdout.write(`export ${n}=${shellQuote(secrets[n])}\n`);
  }
}
