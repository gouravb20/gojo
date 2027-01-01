// gojo artifacts publish, run by an agent, asks the user: it shares files with
// everyone who can read the organization's artifacts repository. Like the
// destructive check this reads the command line only; scripts, aliases and
// here-document bodies are not inspected.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCommand } from './commands/registry.mjs';
import { maskGitUrl } from './core/git.mjs';
import { commandsIn } from './destructive.mjs';

const GOJO = /^gojo(?:\.mjs|\.cmd)?(?:@.*)?$/; // gojo, node .../gojo.mjs, npx @scope/gojo@1
// Options that end the command before it publishes. --json is not one: publish ignores it.
const SENDS_NOTHING = new Set(['-h', '--help', '-v', '--version', '--dry-run']);
const EXPANDS = /[$`]/;
const plain = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '?');

/** Whether `gojo artifacts <args>` publishes. In doubt it does: the word after an option may be that option's value. */
function publishes(args) {
  let found = false;
  let before = '';
  for (const arg of args) {
    const ownWord = !before.startsWith('-') && !EXPANDS.test(before);
    if (ownWord && SENDS_NOTHING.has(arg)) return false;
    if (arg === 'publish') found = true;
    else if (!found && ownWord && !arg.startsWith('-') && !EXPANDS.test(arg)) return false; // another subcommand
    before = arg;
  }
  return found;
}

/** `value` as a folder seen from `dir`, or null when the text alone does not say which one. */
function folderAt(dir, value) {
  if (!value || value.startsWith('-') || EXPANDS.test(value)) return null;
  const place = value.replace(/^~(?=\/|$)/, os.homedir());
  if (!dir && !path.isAbsolute(place)) return null;
  const abs = path.resolve(dir || '/', place);
  return fs.existsSync(abs) ? abs : null;
}

/**
 * What to ask before `text` runs, or null when it publishes no artifacts.
 *   lex             agent.lexShell, or one with a fallback
 *   findWorkspace   agent.findWorkspace
 *   sharedArtifacts (workspace) => { dir, repo, ref, organization } or null
 * The question names the folder and the repository when both are known for sure.
 */
export function publishQuestion(text, { cwd, lex, findWorkspace, sharedArtifacts = () => null }) {
  const questions = new Set();
  let dir = path.resolve(cwd || '.');
  for (const { name, args, words, depth } of commandsIn(text, lex)) {
    // A cd in a subshell or a substitution ends with it; then the place is not certain.
    if (['cd', 'pushd', 'popd'].includes(name)) dir = depth || text.includes('(') || name === 'popd' || args.length !== 1 ? null : folderAt(dir, args[0]);
    words.forEach((word, i) => {
      if (!GOJO.test(path.basename(word)) || findCommand(words[i + 1])?.name !== 'artifacts') return;
      const rest = words.slice(i + 2);
      if (!publishes(rest)) return;
      const flag = rest.lastIndexOf('--workspace');
      let place = dir;
      if (flag >= 0) place = folderAt(dir, rest[flag + 1]);
      else if (text.includes('GOJO_WORKSPACE')) place = null;
      else if (process.env.GOJO_WORKSPACE) place = folderAt(null, process.env.GOJO_WORKSPACE);
      const ws = place && findWorkspace(place)?.ws;
      const shared = ws && sharedArtifacts(ws);
      questions.add(shared
        ? `gojo artifacts publish shares ${shared.dir}${path.sep} with everyone who can read ${plain(maskGitUrl(shared.repo))} (${plain(shared.ref)}), the artifacts repository of ${shared.organization}.`
        : "gojo artifacts publish shares the workspace's artifacts folder with everyone who can read the organization's artifacts repository.");
    });
  }
  return questions.size ? [...questions].join(' ') : null;
}
