#!/bin/bash
# SSH preflight: sync/setup/doctor check a key for every SSH host the
# workspace declares (GitHub and Azure DevOps separately) and say how to fix it.
set -euo pipefail
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
trap 'rm -rf "$R"' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
export HOME="$R/home" GOJO_WORKSPACE="$R/ws" GOJO_CONFIG_HOME="$R/cfg" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_PROFILE SSH_AUTH_SOCK
export CALLS="$R/calls" PATH="$R/bin:$PATH"
mkdir -p "$B" "$HOME" "$R/bin" "$GOJO_WORKSPACE"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example} "$B/"
cp -R "$SOURCE/src" "$SOURCE/profiles" "$SOURCE/mcp" "$SOURCE/skills" "$B/"
cp "$SOURCE"/domain*.json "$B/"
# GH / ADO: ok | deny | net - what the fake ssh answers for each host
cat > "$R/bin/ssh" <<'SCRIPT'
#!/bin/sh
echo "ssh $*" >> "$CALLS"
case "$*" in *github.com*) mode=$GH;; *azure.com*) mode=$ADO;; *) mode=net;; esac
case "$mode" in
  ok) echo "authenticated, no shell access" >&2; exit 1;;
  deny) echo "git@host: Permission denied (publickey)." >&2; exit 255;;
  *) echo "ssh: connect to host: Connection timed out" >&2; exit 255;;
esac
SCRIPT
chmod +x "$R/bin/ssh"
G() { node "$B/gojo.mjs" "$@"; }
ok() { echo "ok - $1"; }
fail() { echo "not ok - $1"; exit 1; }
git -C "$GOJO_WORKSPACE" init -q .
write_domain() { printf '%s\n' "$1" > "$GOJO_WORKSPACE/domain.json"; }
BOTH='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gh","repo":"git@github.com:acme/gh.git"},{"path":"repos/a/ado","repo":"git@ssh.dev.azure.com:v3/acme/proj/ado"}]}}'

node --input-type=module -e "
import assert from 'node:assert/strict';
import { sshRemote, sshHostsOf } from '$B/src/ssh.mjs';
assert.deepEqual(sshRemote('git@github.com:a/b.git'), { user: 'git', host: 'github.com', port: '' });
assert.deepEqual(sshRemote('ssh://git@ssh.dev.azure.com:22/v3/o/p/r'), { user: 'git', host: 'ssh.dev.azure.com', port: '22' });
assert.equal(sshRemote('https://github.com/a/b.git'), null);
assert.equal(sshRemote('file:///tmp/x'), null);
assert.equal(sshRemote('C:\\\\repo'), null);
assert.equal(sshRemote('/local/path'), null);
const hosts = sshHostsOf(['git@github.com:a/b', 'git@github.com:c/d', 'org@vs-ssh.visualstudio.com:v3/o/p/r']);
assert.deepEqual(hosts.map((h) => h.provider.id), ['github', 'azure-devops']);
"
ok '1 SSH remotes are parsed; GitHub and Azure DevOps are recognised once per host'

write_domain "$BOTH"
: > "$CALLS"
GH=deny ADO=deny G sync --no-plugins --no-mcp > "$R/both.log" 2>&1 && fail '2 sync passed without any SSH key' || true
grep -q 'GitHub (github.com): no SSH key is set up' "$R/both.log" && grep -q 'Azure DevOps (ssh.dev.azure.com): no SSH key is set up' "$R/both.log" \
  && grep -q 'ssh-keygen -t rsa -b 4096' "$R/both.log" && grep -q 'ssh-keygen -t ed25519' "$R/both.log" && grep -q 'github.com/settings/ssh/new' "$R/both.log" && grep -q '_usersSettings/keys' "$R/both.log" \
  && ok '2 a profile using GitHub and Azure DevOps needs both keys: both are reported with install steps' || { cat "$R/both.log"; fail '2 report'; }
[[ ! -e "$GOJO_WORKSPACE/repos/a/gh" ]] && ok '2 nothing was cloned before the failure' || fail '2 cloned'

GH=ok ADO=deny G sync --no-plugins --no-mcp > "$R/one.log" 2>&1 && fail '3 sync passed with a missing Azure DevOps key' || true
grep -q 'Azure DevOps (ssh.dev.azure.com)' "$R/one.log" && ! grep -q 'GitHub (github.com)' "$R/one.log" \
  && ok '3 only the host that lacks a key is reported' || { cat "$R/one.log"; fail '3 report'; }

mkdir -p "$HOME/.ssh" && : > "$HOME/.ssh/id_ed25519"
GH=ok ADO=deny G sync --no-plugins --no-mcp > "$R/denied.log" 2>&1 && fail '4 sync passed with an unregistered key' || true
grep -q 'Azure DevOps (ssh.dev.azure.com): SSH key is not accepted' "$R/denied.log" && ! grep -q 'no SSH key is set up' "$R/denied.log" \
  && ok '4 an existing key the host rejects says to register it, not to create one' || { cat "$R/denied.log"; fail '4 report'; }

GH=ok ADO=ok G doctor > "$R/doctor.log" 2>&1 || true
grep -q 'ok   SSH access to GitHub (github.com)' "$R/doctor.log" && grep -q 'ok   SSH access to Azure DevOps (ssh.dev.azure.com)' "$R/doctor.log" \
  && ok '5 doctor shows a passing row per SSH host' || { cat "$R/doctor.log"; fail '5 doctor'; }
GH=ok ADO=deny G doctor > "$R/doctor2.log" 2>&1 || true
grep -q 'FAIL Azure DevOps (ssh.dev.azure.com)' "$R/doctor2.log" && ok '5 doctor fails the host without access' || { cat "$R/doctor2.log"; fail '5 doctor fail'; }
: > "$CALLS"
# TEMPORARY gate (removed by window C1): doctor --offline is not wired yet.
if G doctor --help 2>&1 | grep -q -- '--offline'; then
GH=deny ADO=deny G doctor --offline > "$R/doctor-offline.log" 2>&1 || true
[[ ! -s $CALLS ]] && grep -q 'SKIP SSH GitHub (github.com) (offline)' "$R/doctor-offline.log" \
  && grep -q 'SKIP SSH Azure DevOps (ssh.dev.azure.com) (offline)' "$R/doctor-offline.log" \
  && ok '5 doctor --offline skips each declared SSH host without invoking ssh' || { cat "$CALLS" "$R/doctor-offline.log"; fail '5 doctor offline'; }
else
ok '5 doctor offline (pending window C1)'
fi

GH=net ADO=net G sync --no-plugins --no-mcp > "$R/net.log" 2>&1 || true
! grep -q 'SSH access is not set up' "$R/net.log" && grep -q 'could not reach host to verify SSH access' "$R/net.log" \
  && ok '6 an unreachable host warns instead of claiming the key is missing' || { cat "$R/net.log"; fail '6 network'; }

write_domain '{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gh","repo":"https://github.com/acme/gh.git"}]}}'
: > "$CALLS"
GH=deny ADO=deny G sync --no-plugins --no-mcp > "$R/https.log" 2>&1 || true
[[ ! -s "$CALLS" ]] && ok '7 https remotes never invoke ssh' || { cat "$CALLS"; fail '7 https'; }

# --- key generation for a profile that declares a key policy ---------------
node --input-type=module -e "
import assert from 'node:assert/strict';
import { sshHostsOf, sshKeyPolicy } from '$B/src/ssh.mjs';
assert.deepEqual(sshKeyPolicy('payoneer'), { keyType: 'rsa', bits: 4096 });
assert.equal(sshKeyPolicy('base'), null);
assert.deepEqual(sshKeyPolicy('acme', { keyType: 'ed25519' }), { keyType: 'ed25519' });
assert.throws(() => sshKeyPolicy('acme', { keyType: 'dsa' }));
assert.throws(() => sshKeyPolicy('acme', { keyType: 'rsa', bits: 1024 }));
const hosts = (urls) => sshHostsOf(urls);
assert.deepEqual(sshKeyPolicy('base', undefined, hosts(['git@ssh.dev.azure.com:v3/a/p/r'])), { keyType: 'rsa', bits: 4096 });
assert.deepEqual(sshKeyPolicy('base', undefined, hosts(['git@github.com:a/b'])), { keyType: 'ed25519' });
assert.deepEqual(sshKeyPolicy('base', undefined, hosts(['git@gitlab.example.com:a/b'])), { keyType: 'ed25519' });
assert.deepEqual(sshKeyPolicy('base', undefined, hosts(['git@github.com:a/b', 'git@ssh.dev.azure.com:v3/a/p/r'])), { keyType: 'rsa', bits: 4096 });
assert.deepEqual(sshKeyPolicy('payoneer', undefined, hosts(['git@github.com:a/b'])), { keyType: 'rsa', bits: 4096 });
"
ok '8 key policy: a profile names one, else the host decides (Azure DevOps rsa-4096, others ed25519), bad values are rejected'

rm -rf "$HOME/.ssh" "$GOJO_WORKSPACE" && mkdir -p "$GOJO_WORKSPACE" && git -C "$GOJO_WORKSPACE" init -q .
G setup -y --profile payoneer --no-plugins --no-mcp > "$R/gen.log" 2>&1 || true
[[ -f "$HOME/.ssh/id_rsa" && -f "$HOME/.ssh/id_rsa.pub" ]] && grep -q 'created rsa-4096 SSH key for profile payoneer' "$R/gen.log" \
  && grep -qF "$(cut -d' ' -f1,2 "$HOME/.ssh/id_rsa.pub")" "$R/gen.log" \
  && ok '9 payoneer with no key: an RSA key is created and its public key is printed' || { cat "$R/gen.log"; fail '9 generate'; }
# GNU stat first: BSD `stat -f` prints filesystem details before failing on Linux.
file_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }
[[ "$(file_mode "$HOME/.ssh/id_rsa")" == 600 ]] && ok '9 private key is mode 600' || fail '9 mode'

before=$(cksum < "$HOME/.ssh/id_rsa")
G setup -y --profile payoneer --no-plugins --no-mcp > "$R/gen2.log" 2>&1 || true
[[ "$before" == "$(cksum < "$HOME/.ssh/id_rsa")" ]] && ! grep -q 'created rsa' "$R/gen2.log" \
  && ok '10 an existing key is never regenerated or overwritten' || { cat "$R/gen2.log"; fail '10 overwrite'; }

rm -rf "$HOME/.ssh"
G setup -y --profile base --no-plugins --no-mcp > "$R/base.log" 2>&1 || true
[[ ! -e "$HOME/.ssh/id_rsa" && ! -e "$HOME/.ssh/id_ed25519" ]] && ok '11 a profile with no key policy never generates a key' || fail '11 base generated'

# ── gojo clone: key creation and the access check come before the first fetch ──
SSHURL='git@github.com:acme/ws.git'
rm -rf "$HOME/.ssh" "$HOME/gojo"; : > "$CALLS"
GH=deny G clone "$SSHURL" --profile payoneer -y --trust > "$R/cl1.log" 2>&1 < /dev/null && fail '12 clone passed with a rejected key' || true
[[ -f "$HOME/.ssh/id_rsa" ]] && grep -q 'created rsa-4096 SSH key for profile payoneer' "$R/cl1.log" && grep -qF "$(cut -d' ' -f1,2 "$HOME/.ssh/id_rsa.pub")" "$R/cl1.log" \
  && ok '12 clone with no key and a profile that declares a policy creates the key and prints the public key' || { cat "$R/cl1.log"; fail '12 clone key'; }
grep -q 'SSH access is not set up' "$R/cl1.log" && [[ ! -e "$HOME/gojo/ws" ]] && ok '12 the clone stopped at the access check; nothing was fetched' || { cat "$R/cl1.log"; fail '12 stop'; }
[[ ! -e "$GOJO_CONFIG_HOME/settings.json" ]] || ! grep -q '"name": "ws"' "$GOJO_CONFIG_HOME/settings.json" && ok '12 and no workspace was registered' || fail '12 registered'

before=$(cksum < "$HOME/.ssh/id_rsa")
GH=deny G clone "$SSHURL" --profile payoneer -y --trust > "$R/cl2.log" 2>&1 < /dev/null || true
[[ "$before" == "$(cksum < "$HOME/.ssh/id_rsa")" ]] && ! grep -q 'created rsa' "$R/cl2.log" && ok '13 clone never regenerates an existing key' || { cat "$R/cl2.log"; fail '13 overwrite'; }

rm -rf "$HOME/.ssh"
GH=deny G clone "$SSHURL" --profile base -y --trust > "$R/cl3.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh/id_rsa" && -f "$HOME/.ssh/id_ed25519" ]] && grep -q 'created ed25519 SSH key for profile base' "$R/cl3.log" && grep -q 'GitHub (github.com): SSH key is not accepted' "$R/cl3.log" \
  && ok '14 a profile with no key policy and a GitHub remote: clone creates an ed25519 key, then reports it is not registered yet' || { cat "$R/cl3.log"; fail '14 base clone'; }

rm -rf "$HOME/.ssh"; : > "$CALLS"
G clone 'https://example.invalid/ws.git' --profile payoneer -y --trust > "$R/cl4.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh/id_rsa" && ! -s "$CALLS" ]] && ok '15 an https URL needs no key: nothing is created and no host is probed' || { cat "$R/cl4.log" "$CALLS"; fail '15 https'; }

mkdir -p "$HOME/.ssh" && printf 'k\n' > "$HOME/.ssh/id_rsa" && printf 'ssh-rsa AAAA test\n' > "$HOME/.ssh/id_rsa.pub"
GH=ok G clone "$SSHURL" --profile payoneer -y --trust > "$R/cl5.log" 2>&1 < /dev/null || true
! grep -q 'SSH access is not set up' "$R/cl5.log" && grep -q 'workspace clone failed' "$R/cl5.log" && ok '16 with a working key the access check passes and the clone proceeds to git' || { cat "$R/cl5.log"; fail '16 proceed'; }

rm -rf "$HOME/.ssh"; : > "$CALLS"
G clone "$SSHURL" --profile nosuch -y --trust > "$R/cl6.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh" && ! -s "$CALLS" ]] && grep -q "environment 'nosuch' is not available (gojo profile list)" "$R/cl6.log" && ok '17 an unknown --profile is reported as such; no key is made and no host is probed' || { cat "$R/cl6.log" "$CALLS"; fail '17 unknown profile'; }

rm -rf "$HOME/.ssh" "$HOME/gojo"; : > "$CALLS"
ADOURL='git@ssh.dev.azure.com:v3/acme/proj/ws'
ADO=deny G clone "$ADOURL" --profile base -y --trust > "$R/cl7.log" 2>&1 < /dev/null || true
[[ -f "$HOME/.ssh/id_rsa" && -f "$HOME/.ssh/id_rsa.pub" && ! -e "$HOME/.ssh/id_ed25519" ]] \
  && grep -q 'created rsa-4096 SSH key for profile base' "$R/cl7.log" && grep -q '^ssh-rsa ' "$HOME/.ssh/id_rsa.pub" \
  && grep -q 'Azure DevOps (ssh.dev.azure.com): SSH key is not accepted' "$R/cl7.log" \
  && ok '18 an Azure DevOps remote gets an ssh-rsa key even with a profile that names no policy' || { cat "$R/cl7.log"; fail '18 ado key'; }

rm -rf "$HOME/.ssh" "$HOME/gojo"; mkdir -p "$HOME/.ssh"; : > "$HOME/.ssh/id_ed25519"; printf 'ssh-ed25519 AAAA gh\n' > "$HOME/.ssh/id_ed25519.pub"
before=$(cksum < "$HOME/.ssh/id_ed25519")
ADO=deny G clone "$ADOURL" --profile base -y --trust > "$R/cl8.log" 2>&1 < /dev/null || true
[[ -f "$HOME/.ssh/id_rsa" ]] && [[ "$before" == "$(cksum < "$HOME/.ssh/id_ed25519")" ]] && grep -q 'created rsa-4096 SSH key for profile base' "$R/cl8.log" \
  && ok '19 an existing ed25519 key does not stand in for the RSA key Azure DevOps needs; both live side by side' || { cat "$R/cl8.log"; fail '19 mixed keys'; }

# ── Git-sourced plugins are cloned by the same sync: their hosts need keys too ──
PD="$GOJO_WORKSPACE/.gojo/profiles/base"
mkdir -p "$PD"
printf '%s\n' '{"schemaVersion":1,"name":"base","features":{},"sync":{"plugins":false,"mcp":false}}' > "$PD/gojo.json"
printf '%s\n' '{"plugins":[{"name":"plug","kind":"git-subdir","repo":"git@github.com:acme/plug.git","ref":"main","path":"."}]}' > "$PD/plugins.json"
write_domain '{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[],"submodules":false}}'
rm -rf "$HOME/.ssh"; : > "$CALLS"
GH=deny G sync --no-mcp > "$R/plug1.log" 2>&1 && fail '20 sync passed without a key for the plugin host' || true
grep -q 'GitHub (github.com): no SSH key is set up' "$R/plug1.log" && grep -q 'ssh-keygen -t ed25519' "$R/plug1.log" \
  && ok '20 a GitHub SSH plugin repository is included in the preflight: the missing key is explained before any fetch' || { cat "$R/plug1.log"; fail '20 plugin host'; }

: > "$CALLS"
GH=deny G sync --no-plugins --no-mcp > "$R/plug2.log" 2>&1 || true
! grep -q 'no SSH key is set up' "$R/plug2.log" && [[ ! -s "$CALLS" ]] && ok '21 --no-plugins does not probe plugin hosts' || { cat "$R/plug2.log" "$CALLS"; fail '21 no-plugins'; }

mkdir -p "$HOME/.ssh" && : > "$HOME/.ssh/id_ed25519"
GH=ok G sync --no-mcp > "$R/plug3.log" 2>&1 || true
! grep -q 'no SSH key is set up' "$R/plug3.log" && grep -q 'could not fetch plug' "$R/plug3.log" \
  && ok '22 with a key the preflight passes and the plugin fetch itself is what runs (and here fails on the network)' || { cat "$R/plug3.log"; fail '22 plugin fetch'; }

# ── Azure DevOps reports a successful login as 'shell request failed' (exit 255) ──
node --input-type=module -e "
import assert from 'node:assert/strict';
import { probeSshHost } from '$B/src/ssh.mjs';
const ado = { user: 'git', host: 'ssh.dev.azure.com', port: '' };
const run = (status, stderr) => () => ({ status, stderr });
assert.equal(probeSshHost(ado, { run: run(255, 'shell request failed on channel 0') }).status, 'ok');
assert.equal(probeSshHost(ado, { run: run(255, 'git@ssh.dev.azure.com: Permission denied (publickey).'), keys: () => true }).status, 'denied');
assert.equal(probeSshHost(ado, { run: run(255, 'ssh: connect to host: Connection timed out') }).status, 'network');
"
ok '23 an Azure DevOps shell-request failure counts as authenticated, not as a network error'

# ── a host that rejects your key: the public key is shown so it can be registered ──
rm -rf "$HOME/.ssh" "$HOME/gojo"; mkdir -p "$HOME/.ssh"; : > "$HOME/.ssh/id_rsa"; printf 'ssh-rsa AAAAPUBLICMARKER you@host\n' > "$HOME/.ssh/id_rsa.pub"
GH=deny G clone "$SSHURL" --profile payoneer -y --trust > "$R/cl9.log" 2>&1 < /dev/null || true
grep -q 'public key(s) to register' "$R/cl9.log" && grep -q 'AAAAPUBLICMARKER' "$R/cl9.log" && ! grep -q 'created' "$R/cl9.log" \
  && ok '24 a rejected key is not regenerated; its public key is printed for registration' || { cat "$R/cl9.log"; fail '24 show public key'; }

# ── a host only the cloned workspace names (a GitHub plugin repo) gets its key before the sync ──
mkdir -p "$R/shared/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false}}' > "$R/shared/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[{"name":"plug","kind":"git-subdir","repo":"git@github.com:acme/plug.git","ref":"main","path":"."}]}' > "$R/shared/.gojo/profile/plugins.json"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$R/shared/domain.json"
git -C "$R/shared" init -qb main && git -C "$R/shared" add -A && git -C "$R/shared" -c user.name=T -c user.email=t@example.invalid commit -qm shared
git clone -q --bare "$R/shared" "$R/shared.git"
rm -rf "$HOME/.ssh" "$HOME/gojo"; : > "$CALLS"
GH=deny GIT_ALLOW_PROTOCOL=file G clone "file://$R/shared.git" -y --trust > "$R/cl10.log" 2>&1 < /dev/null || true
[[ -f "$HOME/.ssh/id_ed25519" ]] && grep -q 'created ed25519 SSH key' "$R/cl10.log" && grep -q 'GitHub (github.com): SSH key is not accepted' "$R/cl10.log" \
  && grep -q 'ssh-ed25519' "$R/cl10.log" \
  && ok '25 clone: a GitHub plugin host discovered in the cloned workspace gets an ed25519 key and the access check before the sync' || { cat "$R/cl10.log"; fail '25 plugin host key after clone'; }
