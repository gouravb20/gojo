// Every variable gojo reads, with its default; none is needed for a normal install.
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_WORKSPACE_NAME, readEnv } from '../core/env.mjs';

const ENVIRONMENT_VARIABLES = [
  ['GOJO_WORKSPACE', 'the workspace you stand in, else the registry default', () => path.join(os.homedir(), DEFAULT_WORKSPACE_NAME, DEFAULT_WORKSPACE_NAME)],
  ['GOJO_WORKSPACE_HOME', 'defaultGojoHome setting, else ~/gojo', () => path.join(os.homedir(), DEFAULT_WORKSPACE_NAME)],
  ['GOJO_CONFIG_HOME', '~/.gojo', () => path.join(os.homedir(), '.gojo')],
  ['GOJO_STATE_DIR', '~/.local/share/gojo', () => path.join(os.homedir(), '.local', 'share', 'gojo')],
  ['GOJO_SECRETS_FILE', '~/.gojo.json', () => path.join(os.homedir(), '.gojo.json')],
  ['GOJO_MCP_GATEWAY', 'http://127.0.0.1:3100 (port from GOJO_MCP_PORT)', () => 'http://127.0.0.1:3100'],
  ['GOJO_MCP_REQUIRE_TOKEN', 'on; 0|false|no turns it off (never for a remote gateway)', () => ''],
  ['GOJO_MCP_PACKAGES', '$CLAUDE_CONFIG_DIR/mcp-servers, else ~/.claude/mcp-servers', () => ''],
  ['CLAUDE_CONFIG_DIR', '~/.claude', () => path.join(os.homedir(), '.claude')],
  ['NO_COLOR', 'shell env only; any value turns color off', () => ''],
  ['FORCE_COLOR', 'shell env only; 1 forces color, 0 disables it', () => ''],
];

export function environmentHelp() {
  const width = Math.max(...ENVIRONMENT_VARIABLES.map(([name]) => name.length));
  const rows = ENVIRONMENT_VARIABLES.map(([name, fallback, value]) => {
    const set = process.env[name] || readEnv()[name] || '';
    const inEffect = set && path.resolve(set) !== path.resolve(value() || '\0') && set !== value();
    const row = `  ${name.padEnd(width)}  default: ${fallback}`;
    const shown = row.length > 80 ? `  ${name}\n      default: ${fallback}` : row;
    return `${shown}${inEffect ? `\n  ${' '.repeat(width)}  set:     ${set}` : ''}`;
  });
  return `Environment (optional overrides, also read from .env; none are needed):\n${rows.join('\n')}\n`;
}
