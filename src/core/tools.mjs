import { spawnSync } from 'node:child_process';

/**
 * Command-line tools an environment can declare in its manifest `tools` array,
 * and the public CLIs `gojo init-profile` knows how to detect and install.
 * Only vendor-public tools belong here: an organization's internal CLIs are
 * declared by that organization's profile and travel with it, so the engine
 * carries no organizational knowledge.
 */

export const TOOL_PLATFORMS = ['darwin', 'linux', 'win32'];

const isArgv = (value) => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string' && part);

/** A validation message for a `tools[].install` value, or null when it is valid. */
export function toolInstallProblem(install) {
  if (install === undefined) return null;
  if (isArgv(install)) return null;
  if (install && typeof install === 'object' && !Array.isArray(install)) {
    const keys = Object.keys(install);
    if (!keys.length) return 'install must not be an empty object';
    for (const key of keys) {
      if (!TOOL_PLATFORMS.includes(key)) return `install platform '${key}' must be one of ${TOOL_PLATFORMS.join(', ')}`;
      if (!isArgv(install[key])) return `install.${key} must be a non-empty argument array`;
    }
    return null;
  }
  return 'install must be an argument array, or an object of argument arrays keyed by platform (darwin, linux, win32)';
}

/**
 * The install command for this platform: a plain argv array applies everywhere,
 * an object picks its own platform's entry. Null when the tool cannot be
 * installed automatically here (the caller shows the hint instead).
 */
export function installForPlatform(install, platform = process.platform) {
  if (isArgv(install)) return install;
  if (install && typeof install === 'object' && !Array.isArray(install) && isArgv(install[platform])) return install[platform];
  return null;
}

/** Validation messages for a whole `tools` list (empty when it is valid). */
export function toolsProblems(tools, label = 'tools') {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) return [`${label} must be an array`];
  const problems = [];
  tools.forEach((t, i) => {
    if (!t || typeof t.name !== 'string' || !t.name) problems.push(`${label}[${i}] needs a name`);
    else if (!isArgv(t.check)) problems.push(`${label}[${i}] needs a non-empty check argument array`);
    else {
      const problem = toolInstallProblem(t.install);
      if (problem) problems.push(`${label}[${i}] ${problem}`);
    }
  });
  return problems;
}

/**
 * The tools `gojo setup` handles for a workspace: the environment's own list,
 * then the workspace's (domain.json `tools`), which replaces an environment
 * entry of the same name. The coding agent CLI is a team choice, so it
 * belongs to the workspace; shared host tooling belongs to the environment.
 */
export function mergeTools(profileTools = [], workspaceTools = []) {
  const merged = new Map();
  for (const t of [...(profileTools || []), ...(workspaceTools || [])]) if (t?.name) merged.set(t.name, t);
  return [...merged.values()];
}

/** The shell that runs a one-line installer on each platform. */
const unix = (line) => ['bash', '-lc', line];
const windows = (line) => ['powershell', '-NoProfile', '-Command', line];

/**
 * The public CLIs `gojo init-profile` detects. `scope: 'workspace'` marks a
 * tool that is a team's choice (the coding agent: one team uses Claude Code,
 * another Cursor), so it is declared in domain.json `tools`, never in the
 * environment every team on it shares. `check` doubles as the presence
 * probe and the version report; `install` is the vendor's own command per
 * platform (argv, never a shell string evaluated by gojo itself). A missing
 * platform means "no supported one-liner": the hint is shown instead.
 */
export const KNOWN_TOOLS = [
  {
    name: 'git',
    check: ['git', '--version'],
    install: {
      darwin: ['brew', 'install', 'git'],
      linux: unix('sudo apt-get update && sudo apt-get install -y git'),
      win32: ['winget', 'install', '--id', 'Git.Git', '-e'],
    },
    hint: 'https://git-scm.com/downloads (Linux command is for Debian/Ubuntu)',
  },
  {
    name: 'gh',
    check: ['gh', '--version'],
    install: {
      darwin: ['brew', 'install', 'gh'],
      linux: unix('sudo mkdir -p -m 755 /etc/apt/keyrings && wget -qO- https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && sudo apt-get update && sudo apt-get install -y gh'),
      win32: ['winget', 'install', '--id', 'GitHub.cli', '-e'],
    },
    hint: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md (Linux command is for Debian/Ubuntu and needs wget)',
  },
  {
    name: 'az',
    check: ['az', '--version'],
    install: {
      darwin: ['brew', 'install', 'azure-cli'],
      linux: unix('curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash'),
      win32: ['winget', 'install', '--id', 'Microsoft.AzureCLI', '-e'],
    },
    hint: 'https://learn.microsoft.com/cli/azure/install-azure-cli (Linux command is for Debian/Ubuntu)',
  },
  {
    name: 'jf',
    check: ['jf', '--version'],
    install: {
      darwin: ['brew', 'install', 'jfrog-cli'],
      linux: unix('curl -fL https://install-cli.jfrog.io | sh'),
      win32: ['winget', 'install', '--id', 'JFrog.Cli', '-e'],
    },
    hint: 'https://jfrog.com/getcli/ (Linux command installs into /usr/local/bin and may ask for sudo; it verifies the release checksum first)',
  },
  {
    name: 'claude',
    scope: 'workspace',
    check: ['claude', '--version'],
    install: {
      darwin: unix('curl -fsSL https://claude.ai/install.sh | bash'),
      linux: unix('curl -fsSL https://claude.ai/install.sh | bash'),
      win32: windows('irm https://claude.ai/install.ps1 | iex'),
    },
    hint: 'https://claude.com/claude-code (or: npm install -g @anthropic-ai/claude-code)',
  },
  {
    name: 'cursor',
    scope: 'workspace',
    check: ['cursor', '--version'],
    install: { darwin: ['brew', 'install', '--cask', 'cursor'] },
    hint: 'https://cursor.com/download (Linux and Windows have no supported one-line install)',
  },
  {
    name: 'apm',
    check: ['apm', '--version'],
    install: {
      darwin: ['brew', 'install', 'apm'],
      linux: unix('curl -sSL https://aka.ms/apm-unix | sh'),
      win32: windows('irm https://aka.ms/apm-windows | iex'),
    },
    hint: 'https://microsoft.github.io/apm/getting-started/installation/ (or: pip install apm-cli)',
  },
];

/**
 * Probe one declared tool on this machine. `present` means the check binary
 * exists (its exit status only decides whether a version line is useful);
 * a missing binary is ENOENT, the same convention as the environment checks.
 */
export function probeTool(tool, { run = spawnSync } = {}) {
  const check = tool.check || [tool.name, '--version'];
  const r = run(check[0], check.slice(1), { encoding: 'utf8', timeout: 20000 });
  const present = r.error?.code !== 'ENOENT';
  const version = present && r.status === 0 ? (r.stdout || '').trim().split('\n')[0] : '';
  return { name: tool.name, present, version };
}
