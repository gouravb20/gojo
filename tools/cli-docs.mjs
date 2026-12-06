#!/usr/bin/env node
// Regenerate docs/cli.md from the command registry (src/cli-help.mjs).
//   node tools/cli-docs.mjs          write docs/cli.md
//   node tools/cli-docs.mjs --check  exit 1 when docs/cli.md is out of date
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { markdownHelp } from '../src/cli-help.mjs';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'cli.md');
const want = markdownHelp();
if (process.argv.includes('--check')) {
  const have = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (have !== want) { console.error('docs/cli.md is out of date; run node tools/cli-docs.mjs'); process.exit(1); }
} else {
  fs.writeFileSync(file, want);
  console.log(`wrote ${path.relative(process.cwd(), file) || file}`);
}
