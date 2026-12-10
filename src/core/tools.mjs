import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

/**
 * The shell that runs a one-line installer on each platform. Not a login
 * shell: gojo already passes its PATH (with the root sudo shim first), and a
 * login profile may reset PATH (Debian's /etc/profile does for root). pipefail
 * makes a failed download fail the install instead of piping nothing into sh.
 */
const unix = (line) => ['bash', '-c', `set -o pipefail; ${line}`];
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
      linux: unix('sudo mkdir -p -m 755 /etc/apt/keyrings && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && sudo apt-get update && sudo apt-get install -y gh'),
      win32: ['winget', 'install', '--id', 'GitHub.cli', '-e'],
    },
    hint: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md (Linux command is for Debian/Ubuntu)',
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
    hint: 'https://cursor.com/download (Linux and Windows have no supported one-line install; the Cursor CLI is cursor-agent)',
  },
  {
    name: 'cursor-agent',
    scope: 'workspace',
    check: ['cursor-agent', '--version'],
    install: {
      darwin: unix('curl -fsS https://cursor.com/install | bash'),
      linux: unix('curl -fsS https://cursor.com/install | bash'),
    },
    hint: 'https://cursor.com/cli (the Cursor CLI; installs into ~/.local/bin)',
  },
  {
    name: 'apm',
    check: ['apm', '--version'],
    install: {
      darwin: ['brew', 'install', 'apm'],
      // apm-cli from PyPI: the release-download installer refuses root and
      // depends on GitHub release assets, which corporate proxies often block.
      linux: unix('sudo apt-get update && sudo apt-get install -y pipx && pipx install apm-cli'),
      win32: windows('irm https://aka.ms/apm-windows | iex'),
    },
    hint: 'https://microsoft.github.io/apm/getting-started/installation/ (Linux command is for Debian/Ubuntu; installs apm-cli with pipx into ~/.local/bin)',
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

/**
 * Where vendor installers put user tools (claude, cursor-agent and pipx use
 * ~/.local/bin): a fresh shell - root's in a container above all - often lacks
 * it on PATH. /usr/local/bin (jf) is on every default PATH already.
 */
export function userToolDirs({ home = os.homedir(), platform = process.platform } = {}) {
  return platform === 'win32' ? [] : [path.join(home, '.local', 'bin')];
}

let inheritedPathValue = null;

/** PATH as the user's shell gave it to gojo, before the user tool dirs were added. */
export function inheritedPath() {
  return inheritedPathValue ?? (process.env.PATH || '');
}

/**
 * Append the user tool dirs to gojo's own PATH (idempotent), so every command
 * - setup, sync, plugins, doctor - finds a tool installed there the same way.
 */
export function addUserToolDirsToPath() {
  if (inheritedPathValue === null) inheritedPathValue = process.env.PATH || '';
  process.env.PATH = pathWith(process.env.PATH || '', userToolDirs());
}

/** `envPath` with each of `dirs` appended when it is not there yet. */
export function pathWith(envPath = '', dirs = []) {
  const parts = String(envPath || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) if (dir && !parts.includes(dir)) parts.push(dir);
  return parts.join(path.delimiter);
}

function isExecutableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

/** The first executable called `cmd` on `envPath`, or null. It is never run. */
export function findOnPath(cmd, envPath = process.env.PATH || '', platform = process.platform) {
  if (typeof cmd !== 'string' || !cmd) return null;
  if (cmd.includes('/') || (platform === 'win32' && cmd.includes('\\'))) return isExecutableFile(cmd, platform) ? cmd : null;
  const names = platform === 'win32'
    ? [cmd, ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => `${cmd}${ext.toLowerCase()}`)]
    : [cmd];
  for (const dir of String(envPath || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (isExecutableFile(file, platform)) return file;
    }
  }
  return null;
}

/**
 * A pass-through sudo for root without sudo (a bare container): vendor
 * one-liners say `sudo`, and sudo as root changes nothing. Options are
 * dropped (with the value of those that take one) and the command runs as is.
 */
export const SUDO_SHIM = `#!/bin/sh
# Written by gojo setup: this machine runs as root without sudo, so the sudo in
# a declared install command is a no-op. Options are dropped; the command runs
# as root, through env so that "sudo NAME=value cmd" works. Running as another
# user (-u/-g) needs a real sudo, so that is refused instead of run as root.
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -u|-g|--user|--group)
      case "\${2:-}" in root|0|'#0') shift 2 ;; *) echo "gojo sudo shim: $1 \${2:-} needs a real sudo" >&2; exit 1 ;; esac ;;
    --user=*|--group=*)
      case "\${1#*=}" in root|0|'#0') shift ;; *) echo "gojo sudo shim: $1 needs a real sudo" >&2; exit 1 ;; esac ;;
    -p|-C|-D|-h|--prompt|--close-from|--chdir|--host) shift; [ "$#" -gt 0 ] && shift ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ "$#" -gt 0 ] || exit 0
exec env "$@"
`;

/**
 * PATH entries to put first when running a declared install command: the
 * pass-through sudo in `dir`, only as root, only when there is no sudo and
 * never on Windows. Returns [] when none is needed.
 */
export function installShimDirs({ dir, uid = process.getuid?.(), envPath = process.env.PATH || '', platform = process.platform } = {}) {
  if (!dir || platform === 'win32' || uid !== 0 || findOnPath('sudo', envPath, platform)) return [];
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = path.join(dir, 'sudo');
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== SUDO_SHIM) fs.writeFileSync(file, SUDO_SHIM, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return [dir];
}

export const PATH_BLOCK_BEGIN = '# >>> gojo: tools in ~/.local/bin >>>';
export const PATH_BLOCK_END = '# <<< gojo: tools in ~/.local/bin <<<';

/** The marked shell snippet that puts ~/.local/bin on PATH (POSIX sh, idempotent). */
export function shellPathBlock() {
  return `${PATH_BLOCK_BEGIN}\ncase ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n${PATH_BLOCK_END}\n`;
}

/** Append the block to each of `files` under `home` that lacks it; the files changed. */
export function ensureShellPathBlock({ home = os.homedir(), files = ['.profile', '.bashrc'] } = {}) {
  const changed = [];
  for (const name of files) {
    const file = path.join(home, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.includes(PATH_BLOCK_BEGIN)) continue;
    fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${current ? '\n' : ''}${shellPathBlock()}`);
    changed.push(file);
  }
  return changed;
}

/**
 * Whether a new login bash has `dir` on PATH (no rc file is changed). It
 * starts from `envPath` - the PATH the user's shell gave gojo, not the one
 * gojo extended - or the login shell would just inherit `dir` from gojo.
 */
export function loginShellHasDir(dir, { envPath = process.env.PATH || '', run = spawnSync } = {}) {
  const r = run('bash', ['-lc', 'printf "\\n__gojo_path__%s\\n" "$PATH"'], {
    encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PATH: envPath },
  });
  if (r.error || r.status !== 0) return true; // no answer: say nothing rather than edit rc files
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('__gojo_path__')) || '';
  return line.slice('__gojo_path__'.length).split(':').includes(dir);
}
