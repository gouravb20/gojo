// Help screens, all rendered from the command registry
// (src/commands/registry.mjs): the short top-level help, `gojo <command>
// --help`, `gojo help --all`, bare `gojo` in a workspace, and docs/cli.md.
import { COMMANDS, GROUPS, commandWords, findCommand } from './commands/registry.mjs';

// Callers and tests read the registry through this module too.
export { COMMANDS, GROUPS, commandWords, findCommand };

const COLUMN = 21; // summaries start here in the top-level list

function row(label, summary) {
  const pad = Math.max(1, COLUMN - 2 - label.length);
  return `  ${label}${' '.repeat(pad)}${summary}`;
}

/** Rows of one group, in registry order; entries covered by another share its row. */
function groupRows(group, audience = 'member') {
  return COMMANDS.filter((c) => c.group === group && !c.hidden && !c.coveredBy && (audience === 'maintainer' || c.topLevel !== false)
    && (audience === 'all' || (audience === 'maintainer' ? c.audience === 'maintainer' : c.audience !== 'maintainer')))
    .map((c) => row(c.label || c.name, c.summary));
}

export function renderGroups(groups = GROUPS, audience = 'member') {
  const out = [];
  for (const group of groups) {
    const rows = groupRows(group, audience);
    if (rows.length) out.push(group, ...rows, '');
  }
  return out;
}

const HEADER = ['gojo — the multi-repo workspace for coding agents', '', 'Usage: gojo <command> [options]', ''];
const FOOTER = [
  "Run 'gojo <command> --help' for options, 'gojo help --all' for everything.",
  "Maintainers: 'gojo help --maintainer'. New here? docs/onboarding.md",
];

/** The short help: every group with one line per command. */
export function topLevelHelp() {
  return `${[...HEADER, ...renderGroups(), ...FOOTER].join('\n')}\n`;
}

/** `gojo --help`, `gojo help` and bare `gojo` outside a workspace. */
export function help() { process.stdout.write(topLevelHelp()); }

/** Maintainer commands, kept out of the member quickstart. */
export function maintainerHelp() {
  return `${[...HEADER, ...renderGroups(GROUPS, 'maintainer'),
    "Members: 'gojo help'. Everything, including internals: 'gojo help --all'."].join('\n')}\n`;
}

/** Bare `gojo` inside a workspace: a status summary, then the two everyday groups. */
export function workspaceHelp(summaryLines) {
  return `${[...summaryLines, '', ...renderGroups(GROUPS.slice(0, 2)),
    "More: 'gojo help' lists every command; 'gojo <command> --help' shows options."].join('\n')}\n`;
}

/**
 * Break a usage line longer than width before an option ("[--x" or "--x"),
 * continuing under the first argument so every help screen fits 80 columns.
 */
export function wrapUsage(line, width = 76) {
  if (line.length <= width) return [line];
  const lead = /^(\s*\S+\s+\S+\s+)/.exec(line)?.[1].length || 4;
  const words = line.trim().split(' ');
  const lines = [];
  let current = line.slice(0, line.length - line.trimStart().length);
  let depth = 0; // only break between top-level options, never inside [--a [--b]]
  for (const word of words) {
    const fresh = current.trim() === '';
    if (!fresh && depth === 0 && current.length + 1 + word.length > width && /^\[?-/.test(word)) {
      lines.push(current);
      current = `${' '.repeat(lead)}${word}`;
    } else current = fresh ? `${current}${word}` : `${current} ${word}`;
    depth += (word.match(/\[/g) || []).length - (word.match(/\]/g) || []).length;
  }
  lines.push(current);
  return lines;
}

function indent(text, by = '  ') {
  return text.split('\n').map((line) => (line ? `${by}${line}` : line)).join('\n');
}

/**
 * `gojo <command> --help`, optionally narrowed to one subcommand's usage
 * lines. With all, internal usage lines are included too.
 */
export function commandHelp(word, { sub = '', all = false } = {}) {
  const c = findCommand(word);
  if (!c) return '';
  let usage = (c.usage || []).map((u) => (u.startsWith(' ') ? `     ${u}` : `gojo ${u}`));
  // An internal line is "usage   what it is for"; the note goes on its own line.
  const internal = (c.internal || []).flatMap((u) => {
    const [use, note] = u.split(/\s{3,}/);
    return note ? [`gojo ${use}`, `    ${note}`] : [`gojo ${use}`];
  });
  if (sub && !all) {
    const narrowed = usage.filter((u) => u.split(/\s+/)[2]?.split('|').includes(sub) || u.split(/\s+/)[2] === `[${sub}]`);
    if (narrowed.length) usage = narrowed;
  }
  const out = [`gojo ${c.name} — ${c.summary}`, ...(c.experimental ? ['Experimental: options and output may change.'] : []), ''];
  if (usage.length) out.push('Usage:', indent(usage.flatMap((u) => wrapUsage(u)).join('\n')), '');
  if (internal.length && (all || c.hidden)) out.push(c.hidden ? 'Usage (internal):' : 'Internal:', indent(internal.join('\n')), '');
  if (c.details) out.push(c.details, '');
  let examples = c.examples || [];
  if (sub && !all) {
    const narrowed = examples.filter((ex) => new RegExp(`gojo ${c.name} ${sub}\\b`).test(ex));
    if (narrowed.length) examples = narrowed;
  }
  if (examples.length) out.push('Examples:', indent(examples.join('\n')), '');
  if (c.aliases?.length) out.push(`Also runs as: ${c.aliases.map((a) => `gojo ${a}`).join(', ')}`, '');
  while (out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n`;
}

/** `gojo help --all`: every command in full, grouped, internals included, then the environment. */
export function fullHelp(environmentText = '') {
  const out = [...HEADER];
  const ordered = [...GROUPS.map((g) => COMMANDS.filter((c) => c.group === g)), COMMANDS.filter((c) => !c.group)];
  const titles = [...GROUPS, 'Internal'];
  ordered.forEach((entries, i) => {
    if (!entries.length) return;
    out.push(`== ${titles[i]}`, '');
    for (const c of entries) out.push(commandHelp(c.name, { all: true }).trimEnd(), '');
  });
  if (environmentText) out.push('== Environment', '', environmentText.trimEnd(), '');
  return `${out.join('\n').trimEnd()}\n`;
}

function codeBlock(lines) { return ['```', ...lines, '```']; }

/** docs/cli.md: the same registry as Markdown (tools/cli-docs.mjs writes it; a test checks it is current). */
export function markdownHelp() {
  const out = [
    '# gojo command reference', '',
    '<!-- Generated from src/cli-help.mjs by `node tools/cli-docs.mjs`; do not edit by hand. -->', '',
    'Run `gojo <command> --help` for one command, `gojo help --all` for everything',
    'including the environment variables gojo reads.', '',
  ];
  const sections = [...GROUPS.map((g) => [g, COMMANDS.filter((c) => c.group === g)]), ['Internal', COMMANDS.filter((c) => !c.group)]];
  for (const [title, entries] of sections) {
    if (!entries.length) continue;
    out.push(`## ${title}`, '');
    for (const c of entries) {
      // commandHelp's first line is the title and its second is blank; the rest is the body.
      const [title, , ...body] = commandHelp(c.name, { all: true }).trimEnd().split('\n');
      out.push(`### gojo ${c.name}`, '', title.replace(/^gojo \S+ — /, ''), '', ...codeBlock(body), '');
    }
  }
  return `${out.join('\n').trimEnd()}\n`;
}
