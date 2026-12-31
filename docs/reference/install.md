# Install and requirements

Installing gojo, what it needs, how to launch it, and a fresh Linux machine or container. The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

## Install

Homebrew is the primary install on macOS:

    brew install gouravb20/tap/gojo

npm or pnpm (macOS or Linux; Node 18+, and Python 3 for MCP setup and the
gateway):

    npm install -g @gouravb20/gojo
    pnpm add -g @gouravb20/gojo

On **Linux, npm is the recommended install**: the Homebrew tap works there but
can lag behind the npm release, so `brew install gouravb20/tap/gojo` may give
an older gojo. If your Node comes from the distribution package (apt), npm's
global prefix is `/usr/local`, which your account cannot write, and
`npm install -g` fails with `EACCES: permission denied`. Give npm a per-user
prefix once and put it on `PATH` — never run npm or gojo with `sudo`:

    npm config set prefix ~/.npm-global
    echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.bashrc   # or ~/.zshrc
    npm install -g @gouravb20/gojo

(Installing Node with nvm or another version manager avoids the prefix change:
npm then installs into the manager's own directory.)

Install it one way only: npm's and Homebrew's global `bin/gojo` can be the
same path, and a pnpm global bin directory usually precedes Homebrew on PATH.
`gojo --version` prints the version of the executable that would run. That
version comes from the `package.json` next to `gojo.mjs`, so npm, Homebrew and
full-clone layouts all work as packaged; a hand-made copy of only `gojo.mjs`
needs the adjacent `package.json` and `src/` directory, and otherwise reports
`cannot read valid package.json ... reinstall gojo`.

or clone the source and run it in place (Node 18+; Python 3 for MCP setup and
the gateway). Clone it **outside the workspace home** — `~/gojo` is where
workspaces live, so use `~/src/gojo`:

    git clone https://github.com/gouravb20/gojo.git ~/src/gojo
    node ~/src/gojo/gojo.mjs --help

## Requirements and launch

- Node.js 18+ for the CLI. **Node 20+ is recommended and is what MCP stdio
  servers expect**; `gojo mcp status` prints
  `node: <version> (too old for some stdio servers; install Node 20+)` on an
  older one. Ubuntu 24.04 ships Node 18, so install Node 20 from NodeSource
  (`curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -` then
  `sudo apt install -y nodejs`) or with nvm.
- Git
- Python 3 for MCP setup and the gateway (`sudo apt install python3` on
  Debian/Ubuntu).
- APM only when profile/domain packages are enabled

Optional tools, by feature:

- `gcloud` with Application Default Credentials (`gcloud auth
  application-default login`) for MCP routes declared with
  `auth: "google-adc"`.
- An SSH key approved by the remote host for private repositories and bundle
  sources; gojo preflights every SSH Git host with `git ls-remote` and names
  what is missing.
- the `apm` CLI for `gojo plugins sync` and any profile/domain APM packages.
- Anything else a team needs is declared per environment in the `checks` list
  of its `gojo.json` (see [Profiles](profiles.md)), which `gojo setup` runs and reports.

```bash
./gojo --help                 # macOS/Linux/WSL; ./gojo links to gojo.mjs
node gojo.mjs --help          # equivalent, portable invocation
gojo.cmd --help               # native Windows shim
gojo worktree --help          # one command: usage, details and examples
gojo repo update --help       # narrowed to one subcommand
gojo help --all               # every command, internals and environment variables
```

Bare `gojo` inside a workspace prints where you are and the everyday commands.
The full reference is [docs/cli.md](../cli.md), generated from the same
registry as the help (`node tools/cli-docs.mjs`).

Unknown or stray positional arguments are rejected with
`error: unexpected argument ...` before any side effect.

Output is colored only when the stream is a terminal, so redirected output,
pipes and logs stay plain text: the `==>` prefix is cyan, `warning:` yellow,
`error:` red, and doctor/profile status rows green `ok`, red `FAIL` and yellow
`WARN`. `NO_COLOR` (any non-empty value, [no-color.org](https://no-color.org))
turns color off; `FORCE_COLOR=1` turns it on for a pipe and `FORCE_COLOR=0`
off. `gojo help --all` lists both.

`.env` contains only local, non-secret settings; `.env.example` documents the
supported variables. Credentials live outside this folder and outside the
workspace in a mode-0600 store (default `~/.gojo.json`).

## Fresh Linux machine or container

These commands set up a shared workspace on a new Ubuntu machine or container
(tested with `ubuntu:24.04`, as root, where `sudo` is not needed):

```bash
apt-get update && apt-get install -y ca-certificates curl git openssh-client python3
curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y nodejs
npm install -g @gouravb20/gojo
# Put your credentials in place first: SSH keys and known_hosts in ~/.ssh,
# the APM registry configuration (~/.apm/config.json), MCP credentials.
gojo clone <workspace-ssh-url> --team <team> --trust --install-tools --install-plugin
cd ~/gojo/<organization>/<team>
gojo hooks install --scope user
gojo doctor
```

`gojo clone` continues into `gojo setup` in the same process: `--install-tools`
installs the declared tools (and the `azure-devops` extension of `az` for an
Azure DevOps workspace), `--install-plugin` installs the official gojo Claude
plugin without a prompt, and `--no-setup` stops after the clone, when you run
`gojo setup --install-tools` yourself.

- `gojo clone` checks out every repository at its locked commit. When APM is
  not installed yet, it stages the mandatory plugins and leaves their install,
  and the workspace's APM skills, to `gojo setup`.
- `gojo setup --install-tools` installs each declared tool that is missing,
  then the plugins. `gojo setup --install-plugin` also installs the official
  `gojo@gojo` Claude Code plugin; without that flag, a terminal setup offers it
  and a non-interactive setup only prints the install command. It installs only what the environment or the workspace
  declares, so APM must be declared there (or installed by hand). It exits 1
  when an install failed or left its tool missing, or when a plugin failed. A
  tool with no install command for this platform only gets a warning.
- Every gojo command also looks for tools in `~/.local/bin`, after the
  directories on your `PATH`.
- Open a new shell afterwards so it picks up the `~/.local/bin` PATH block.
- Behind a TLS-inspecting proxy, add its root CA to
  `/usr/local/share/ca-certificates/` and run `update-ca-certificates` before
  anything else. Node-based tools also need `NODE_EXTRA_CA_CERTS`.
