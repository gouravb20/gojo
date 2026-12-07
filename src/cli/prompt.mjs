import readline from 'node:readline/promises';
import { fail } from './output.mjs';
export async function askText(question, fallback = '') {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ''} `)).trim();
  rl.close();
  return answer || fallback;
}

export async function askYes(question, fallback = true) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase();
  rl.close();
  if (!answer) return fallback;
  return answer === 'y' || answer === 'yes';
}

export async function askChoice(question, options, fallback) {
  if (!process.stdin.isTTY) return fallback;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  options.forEach((option, i) => process.stdout.write(`  ${i + 1}) ${option}${option === fallback ? ' (current)' : ''}\n`));
  const answer = (await rl.question(`${question} [${fallback}] `)).trim();
  rl.close();
  if (!answer) return fallback;
  const picked = options[Number(answer) - 1] || (options.includes(answer) ? answer : null);
  return picked || fail(`'${answer}' is not one of: ${options.join(', ')}`);
}
