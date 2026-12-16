import { commandHelp, fullHelp, help, maintainerHelp } from '../cli-help.mjs';
import { environmentHelp } from '../host/environment.mjs';
import { fail } from '../cli/output.mjs';
/** `gojo help [command [subcommand]]`, `gojo help --all|--maintainer`. */
export function run(opts) {
  if (opts.maintainer) { process.stdout.write(maintainerHelp()); return; }
  if (opts.all) { process.stdout.write(fullHelp(environmentHelp())); return; }
  const [word, sub] = opts.positionals;
  if (!word) return help();
  const text = commandHelp(word, sub);
  if (!text) fail(`unknown command: ${word} (see gojo help)`);
  process.stdout.write(text);
}
