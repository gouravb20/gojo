// Commands the console shows instead of running: anything that installs, asks for
// credentials, changes the route selection or restarts the gateway stays in a terminal.

export function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_/.,:@%+=-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** Prefix a command list with `cd <workspace>` when the path is known. */
export function inWorkspace(path, lines) {
  return path ? [`cd ${shellQuote(path)}`, ...lines] : lines;
}

/** `gojo mcp use` replaces the machine's selection, so keep the current one and add `name`. */
export function selectCommands(selected, name) {
  const names = [...new Set([...(selected || []), name])].sort();
  return [`gojo mcp use ${names.map(shellQuote).join(' ')}`, 'gojo mcp restart'];
}

export const addMcpCommand = (name) => `gojo add-mcp ${shellQuote(name)}`;

export const CONSOLE_OPEN = 'gojo console open';
export const RESTART = 'gojo mcp restart';
export const BUNDLE_SYNC = 'gojo mcp bundle sync';
export const SETUP = 'gojo setup';
export const SYNC = 'gojo sync';
export const ARTIFACTS_UP = 'gojo artifacts up';
export const REFRESH_SYNC = 'gojo sync --no-plugins --no-mcp --no-agents';
