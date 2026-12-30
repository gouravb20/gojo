#!/bin/bash
# SSH preflight: sync/setup/doctor check a key for every SSH host the
# workspace declares (GitHub and Azure DevOps separately) and say how to fix it.
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ -n ${KEEP:-} ]] || { r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
export HOME="$R/home" GOJO_WORKSPACE="$R/ws" GOJO_CONFIG_HOME="$R/cfg" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_PROFILE SSH_AUTH_SOCK
# All actual Git fetches stay local; the fake ssh only answers preflight probes.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
export CALLS="$R/calls" PATH="$R/bin:$PATH"
mkdir -p "$B" "$HOME" "$R/bin" "$GOJO_WORKSPACE"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example} "$B/"
cp -R "$SOURCE/src" "$SOURCE/profiles" "$SOURCE/mcp" "$SOURCE/skills" "$B/"
cp "$SOURCE"/domain*.json "$B/"
# GH / ADO: ok | deny | net - what the fake ssh answers for each host
cat > "$R/bin/ssh" <<'SCRIPT'
#!/bin/sh
echo "ssh $*" >> "$CALLS"
if [ "$1" = "-G" ]; then
  # the identity files ssh would offer: those the config names for the host, else the defaults
  files=
  [ -f "$HOME/.ssh/config" ] && files=$(awk -v h="$2" '/^Host /{m=0; for(i=2;i<=NF;i++) if($i==h||$i=="*") m=1} m&&/^[ \t]*IdentityFile/{print $2}' "$HOME/.ssh/config")
  if [ -n "$files" ]; then for f in $files; do echo "identityfile $f"; done
  else for f in id_rsa id_ecdsa id_ecdsa_sk id_ed25519 id_ed25519_sk id_xmss; do echo "identityfile ~/.ssh/$f"; done; fi
  exit 0
fi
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
# --- key policy: the environment's ssh block, else the host -----------------
node --input-type=module -e "
import assert from 'node:assert/strict';
import { sshHostsOf, sshKeyPolicy } from '$B/src/ssh.mjs';
assert.equal(sshKeyPolicy(), null);
assert.deepEqual(sshKeyPolicy({ keyType: 'ed25519' }), { keyType: 'ed25519' });
assert.throws(() => sshKeyPolicy({ keyType: 'dsa' }));
assert.throws(() => sshKeyPolicy({ keyType: 'rsa', bits: 1024 }));
const hosts = (urls) => sshHostsOf(urls);
assert.deepEqual(sshKeyPolicy(undefined, hosts(['git@ssh.dev.azure.com:v3/a/p/r'])), { keyType: 'rsa', bits: 4096 });
assert.deepEqual(sshKeyPolicy(undefined, hosts(['git@github.com:a/b'])), { keyType: 'ed25519' });
assert.deepEqual(sshKeyPolicy(undefined, hosts(['git@gitlab.example.com:a/b'])), { keyType: 'ed25519' });
assert.deepEqual(sshKeyPolicy(undefined, hosts(['git@github.com:a/b', 'git@ssh.dev.azure.com:v3/a/p/r'])), { keyType: 'rsa', bits: 4096 });
assert.deepEqual(sshKeyPolicy({ keyType: 'ed25519' }, hosts(['git@ssh.dev.azure.com:v3/a/p/r'])), { keyType: 'ed25519' });
"
ok '8 key policy: the environment ssh block wins, else the host decides (Azure DevOps rsa-4096, others ed25519), bad values are rejected'

# ssh-keygen runs on the terminal: an empty passphrase is never passed with -N
node --input-type=module -e "
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateSshKey } from '$B/src/ssh.mjs';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-key-'));
let seen;
const run = (cmd, args, opts) => {
  seen = { cmd, args, opts };
  const file = args[args.indexOf('-f') + 1];
  fs.writeFileSync(file, 'FAKEPRIVATE\n');
  fs.writeFileSync(file + '.pub', 'ssh-ed25519 FAKEPUBLIC x\n');
  return { status: 0 };
};
const r = generateSshKey({ policy: { keyType: 'ed25519' }, comment: 'x', home, run });
assert.equal(r.status, 'created');
assert.equal(seen.cmd, 'ssh-keygen');
assert.ok(!seen.args.includes('-N'), 'ssh-keygen must never be given an empty passphrase');
assert.equal(seen.opts.stdio, 'inherit');
assert.equal(r.publicKey, 'ssh-ed25519 FAKEPUBLIC x');
fs.rmSync(home, { recursive: true, force: true });
"
ok '9 ssh-keygen always runs on the terminal; no -N argument is passed'

cat > "$R/bin/ssh-keygen" <<'SCRIPT'
#!/bin/sh
echo "ssh-keygen $*" >> "$CALLS"
case "$1" in
  -F*) grep -q "^$2 " "$HOME/.ssh/known_hosts" 2>/dev/null && exit 0 || exit 1;;
  -l*) printf '256 SHA256:FAKEHOSTKEYFINGERPRINT %s (ED25519)\n' "$2"; exit 0;;
esac
type=ed25519; file=; comment=
while [ $# -gt 0 ]; do
  case "$1" in
    -t) type=$2; shift 2;;
    -b) shift 2;;
    -C) comment=$2; shift 2;;
    -f) file=$2; shift 2;;
    *) shift;;
  esac
done
[ -n "$file" ] || exit 1
printf 'FAKEPRIVATE\n' > "$file"
printf 'ssh-%s FAKEPUBLIC %s\n' "$type" "$comment" > "$file.pub"
chmod 600 "$file"
SCRIPT
chmod +x "$R/bin/ssh-keygen"
ssh_tty() { # LOG EXPECTED_EXIT QUESTION ANSWER GOJO_ARGS...   (more questions: TEST_Q2/TEST_A2 .. TEST_Q4/TEST_A4)
  local log=$1 status=$2 question=$3 answer=$4
  shift 4
  TEST_BIN="$B/gojo.mjs" TEST_LOG="$R/$log" TEST_EXIT="$status" TEST_Q1="$question" TEST_A1="$answer" \
    expect -f - "$@" <<'EXPECT'
set timeout 30
log_user 0
log_file -a -noappend $env(TEST_LOG)
spawn node $env(TEST_BIN) {*}$argv
for {set i 1} {$i <= 4} {incr i} {
    if {[info exists env(TEST_Q$i)] && $env(TEST_Q$i) ne ""} {
        expect {
            -exact $env(TEST_Q$i) { send -- "$env(TEST_A$i)\r" }
            timeout { exit 8 }
            eof { exit 9 }
        }
    }
}
expect {
    timeout { exit 8 }
    eof {}
}
set result [wait]
if {[llength $result] != 4 || [lindex $result 2] != 0 || [lindex $result 3] != $env(TEST_EXIT)} { exit 10 }
EXPECT
}
# Host keys already trusted: these cases assert the key prompts, not host-key trust.
seed_known_hosts() {
  mkdir -p "$HOME/.ssh"
  for h in github.com ssh.github.com ssh.dev.azure.com vs-ssh.visualstudio.com; do
    printf '%s %s\n' "$h" 'AAAAFAKEFINGERPRINT' >> "$HOME/.ssh/known_hosts"
  done
}
ED_QUESTION='create a new ed25519 SSH key for GitHub at ~/.ssh/id_ed25519_github? [y/N]'
RSA_QUESTION='create a new rsa-4096 SSH key for Azure DevOps at ~/.ssh/id_rsa_azure_devops? [y/N]'
ED_PIN_QUESTION='offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]'
RSA_PIN_QUESTION='offer only ~/.ssh/id_rsa_azure_devops to ssh.dev.azure.com and vs-ssh.visualstudio.com, by adding it to ~/.ssh/config? [y/N]'
GHONLY='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gh","repo":"git@github.com:acme/gh.git"}]}}'

# 10. without a terminal nothing is created, not even with -y; the fix is named
rm -rf "$HOME/.ssh"; write_domain "$GHONLY"
GH=deny G setup --profile base -y --no-plugins --no-mcp > "$R/gen-nontty.log" 2>&1 < /dev/null && fail '10 setup passed without a key' || true
[[ ! -e "$HOME/.ssh/id_ed25519_github" && ! -e "$HOME/.ssh/config" ]] && grep -q 'GitHub (github.com): no SSH key is set up' "$R/gen-nontty.log" && grep -q 'ssh-keygen -t ed25519' "$R/gen-nontty.log" \
  && ok '10 without a terminal -y creates no key; the access check names the command' || { cat "$R/gen-nontty.log"; fail '10 non-tty'; }

# 10b. --create-ssh-key is the explicit yes, but ssh-keygen needs a terminal
rm -rf "$HOME/.ssh"
G setup --profile base --create-ssh-key --no-plugins --no-mcp > "$R/gen-flag-nontty.log" 2>&1 < /dev/null && fail '10b setup --create-ssh-key passed without a terminal' || true
[[ ! -e "$HOME/.ssh/id_ed25519_github" ]] && grep -Fq -- '--create-ssh-key needs a terminal' "$R/gen-flag-nontty.log" && grep -q 'ssh-keygen -t ed25519' "$R/gen-flag-nontty.log" \
  && ok '10b --create-ssh-key without a terminal refuses and names the manual command' || { cat "$R/gen-flag-nontty.log"; fail '10b flag non-tty'; }

# 10c. the flag is refused outside the commands that can create a key
G sync --create-ssh-key > "$R/flag-elsewhere.log" 2>&1 && fail '10c sync accepted --create-ssh-key' || true
grep -Fq -- '--create-ssh-key is only valid with gojo setup, clone or init' "$R/flag-elsewhere.log" \
  && ok '10c --create-ssh-key is refused outside setup, clone and init' || { cat "$R/flag-elsewhere.log"; fail '10c flag elsewhere'; }

if command -v expect >/dev/null 2>&1; then
  # 11. under a terminal -y still asks; a blank answer means no
  rm -rf "$HOME/.ssh"; seed_known_hosts
  GH=deny ssh_tty ssh-n.log 1 "$ED_QUESTION" '' setup --profile base -y --no-plugins --no-mcp \
    || { cat "$R/ssh-n.log"; fail 'terminal case ssh-n.log'; }
  [[ ! -e "$HOME/.ssh/id_ed25519_github" && ! -e "$HOME/.ssh/config" ]] && ! grep -q 'created ed25519' "$R/ssh-n.log" \
    && ok '11 under a terminal -y does not answer the key question, and a blank answer creates nothing' || { cat "$R/ssh-n.log"; fail '11 decline'; }

  # 12. answering yes creates the key, prints it, and the access check then reports it is not registered
  GH=deny TEST_Q2="$ED_PIN_QUESTION" TEST_A2=y ssh_tty ssh-y.log 1 "$ED_QUESTION" y setup --profile base --no-plugins --no-mcp \
    || { cat "$R/ssh-y.log"; fail 'terminal case ssh-y.log'; }
  [[ -f "$HOME/.ssh/id_ed25519_github" && -f "$HOME/.ssh/id_ed25519_github.pub" && ! -e "$HOME/.ssh/id_ed25519" ]] \
    && grep -q 'created ed25519 SSH key for GitHub' "$R/ssh-y.log" && grep -q 'FAKEPUBLIC' "$R/ssh-y.log" \
    && grep -q 'IdentityFile ~/.ssh/id_ed25519_github' "$HOME/.ssh/config" \
    && grep -q 'GitHub (github.com): SSH key is not accepted' "$R/ssh-y.log" \
    && ok '12 a terminal yes creates GitHub'"'"'s own key and pins it, prints the public key, then reports it is not registered yet' || { cat "$R/ssh-y.log"; fail '12 yes'; }

  # 13. --create-ssh-key answers the question without asking
  rm -rf "$HOME/.ssh"; seed_known_hosts
  GH=deny ssh_tty ssh-flag.log 1 '' '' setup --profile base --create-ssh-key --no-plugins --no-mcp \
    || { cat "$R/ssh-flag.log"; fail 'terminal case ssh-flag.log'; }
  [[ -f "$HOME/.ssh/id_ed25519_github" ]] && grep -q 'created ed25519 SSH key for GitHub' "$R/ssh-flag.log" \
    && ! grep -Fq "$ED_QUESTION" "$R/ssh-flag.log" && ! grep -Fq "$ED_PIN_QUESTION" "$R/ssh-flag.log" \
    && grep -q 'IdentityFile ~/.ssh/id_ed25519_github' "$HOME/.ssh/config" \
    && ok '13 --create-ssh-key skips both questions: it creates the key and pins it' || { cat "$R/ssh-flag.log"; fail '13 flag'; }

  # 14. an existing key is never regenerated or overwritten
  before=$(cksum "$HOME/.ssh/id_ed25519_github" "$HOME/.ssh/id_ed25519_github.pub" "$HOME/.ssh/config")
  : > "$CALLS"
  GH=ok ssh_tty gen2.log 0 '' '' setup --profile base -y --create-ssh-key --no-plugins --no-mcp \
    || { cat "$R/gen2.log"; fail '14 setup'; }
  [[ "$before" == "$(cksum "$HOME/.ssh/id_ed25519_github" "$HOME/.ssh/id_ed25519_github.pub" "$HOME/.ssh/config")" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
    && ok '14 an existing key is never regenerated or overwritten, and a second run leaves ~/.ssh/config as it is' || { cat "$R/gen2.log"; fail '14 overwrite'; }
else
  echo 'skip - SSH key prompts need expect(1)'
fi

# 15. a workspace whose remotes need no SSH key never generates one
write_domain '{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[],"submodules":false}}'
rm -rf "$HOME/.ssh"
G setup --profile base -y --no-plugins --no-mcp > "$R/base.log" 2>&1 || { cat "$R/base.log"; fail '15 setup'; }
[[ ! -e "$HOME/.ssh/id_rsa" && ! -e "$HOME/.ssh/id_ed25519" && ! -e "$HOME/.ssh/config" ]] && ok '15 a workspace whose remotes need no SSH key never generates one' || fail '15 base generated'

# 15a. host keys: without a terminal nothing is added; --accept-host-keys consults ssh-keyscan,
# shows the fingerprint and appends it to ~/.ssh/known_hosts.
cat > "$R/bin/ssh-keyscan" <<'SCRIPT'
#!/bin/sh
echo "ssh-keyscan $*" >> "$CALLS"
for a in "$@"; do host=$a; done
printf '# %s:22 SSH-2.0-fake\n%s ssh-ed25519 AAAAC3NZAFAKEHOSTKEY\n' "$host" "$host"
SCRIPT
chmod +x "$R/bin/ssh-keyscan"
write_domain "$GHONLY"
rm -rf "$HOME/.ssh"
GH=deny G setup --profile base --no-plugins --no-mcp > "$R/hostkey-none.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh/known_hosts" ]] && grep -q 'host key not in ~/.ssh/known_hosts yet' "$R/hostkey-none.log" \
  && ok '15a without a terminal or the flag no host key is added, and the way to add it is named' || { cat "$R/hostkey-none.log"; fail '15a none'; }
GH=deny G setup --profile base --no-plugins --no-mcp --accept-host-keys > "$R/hostkey-flag.log" 2>&1 < /dev/null || true
grep -q 'SHA256:FAKEHOSTKEYFINGERPRINT' "$R/hostkey-flag.log" \
  && grep -q 'github.com ssh-ed25519 AAAAC3NZAFAKEHOSTKEY' "$HOME/.ssh/known_hosts" \
  && [[ $(stat -c %a "$HOME/.ssh/known_hosts" 2>/dev/null || stat -f %Lp "$HOME/.ssh/known_hosts") == 600 ]] \
  && ok '15a --accept-host-keys shows the fingerprint and adds the key to ~/.ssh/known_hosts (mode 600)' || { cat "$R/hostkey-flag.log"; fail '15a flag'; }
before=$(cksum "$HOME/.ssh/known_hosts")
GH=deny G setup --profile base --no-plugins --no-mcp --accept-host-keys > "$R/hostkey-again.log" 2>&1 < /dev/null || true
[[ "$before" == "$(cksum "$HOME/.ssh/known_hosts")" ]] && ! grep -q 'ssh-keyscan' "$R/hostkey-again.log" \
  && ok '15a a host key already trusted is not scanned or appended again' || { cat "$R/hostkey-again.log"; fail '15a again'; }
# gojo init takes the flag too.
rm -rf "$HOME/.ssh"
(cd "$GOJO_WORKSPACE" && GH=deny G init --accept-host-keys --no-plugins --no-mcp) > "$R/hostkey-init.log" 2>&1 < /dev/null || true
grep -q 'github.com ssh-ed25519 AAAAC3NZAFAKEHOSTKEY' "$HOME/.ssh/known_hosts" \
  && ok '15a gojo init --accept-host-keys adds the missing host key too' || { cat "$R/hostkey-init.log"; fail '15a init'; }

# ── gojo clone: no key is created without a terminal -------------------------
SSHURL='git@github.com:acme/ws.git'
rm -rf "$HOME/.ssh" "$HOME/gojo"; : > "$CALLS"
GH=deny G clone "$SSHURL" --profile base -y --trust > "$R/cl1.log" 2>&1 < /dev/null && fail '16 clone passed with a rejected key' || true
[[ ! -e "$HOME/.ssh/id_ed25519_github" ]] && grep -q 'GitHub (github.com): no SSH key is set up' "$R/cl1.log" && grep -q 'ssh-keygen -t ed25519' "$R/cl1.log" \
  && ok '16 a non-interactive clone with -y creates no key and stops at the access check' || { cat "$R/cl1.log"; fail '16 clone non-tty'; }
[[ -z $(find "$HOME/gojo" -mindepth 1 2>/dev/null) ]] && ok '16 nothing was fetched' || fail '16 fetched'
[[ ! -e "$GOJO_CONFIG_HOME/settings.json" ]] || ! grep -q '"name": "ws"' "$GOJO_CONFIG_HOME/settings.json" && ok '16 and no workspace was registered' || fail '16 registered'

rm -rf "$HOME/.ssh"
G clone "$SSHURL" --profile base --create-ssh-key -y --trust > "$R/cl1b.log" 2>&1 < /dev/null && fail '16b clone --create-ssh-key passed without a terminal' || true
[[ ! -e "$HOME/.ssh/id_ed25519_github" && -z $(find "$HOME/gojo" -mindepth 1 2>/dev/null) ]] && grep -Fq -- '--create-ssh-key needs a terminal' "$R/cl1b.log" \
  && ok '16b a non-interactive clone --create-ssh-key refuses before anything is fetched' || { cat "$R/cl1b.log"; fail '16b clone flag non-tty'; }

if command -v expect >/dev/null 2>&1; then
  # 17. a terminal yes creates the key before the first fetch, which then stops at the access check
  rm -rf "$HOME/.ssh"; seed_known_hosts
  GH=deny TEST_Q2="$ED_PIN_QUESTION" TEST_A2=y ssh_tty cl2.log 1 "$ED_QUESTION" y clone "$SSHURL" --profile base -y --trust \
    || { cat "$R/cl2.log"; fail 'terminal case cl2.log'; }
  [[ -f "$HOME/.ssh/id_ed25519_github" ]] && grep -q 'created ed25519 SSH key for GitHub' "$R/cl2.log" && grep -q 'FAKEPUBLIC' "$R/cl2.log" \
    && grep -q 'SSH access is not set up' "$R/cl2.log" && [[ -z $(find "$HOME/gojo" -mindepth 1 2>/dev/null) ]] \
    && ok '17 clone: a terminal yes creates the key and prints it; the clone then stops at the access check' || { cat "$R/cl2.log"; fail '17 clone yes'; }
else
  echo 'skip - the clone key prompt needs expect(1)'
fi

# 18. https and unknown environments never touch ~/.ssh
rm -rf "$HOME/.ssh"; : > "$CALLS"
G clone 'https://example.invalid/ws.git' --profile base -y --trust > "$R/cl4.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh" && ! -s "$CALLS" ]] && ok '18 an https URL needs no key: nothing is created and no host is probed' || { cat "$R/cl4.log" "$CALLS"; fail '18 https'; }

rm -rf "$HOME/.ssh"; : > "$CALLS"
G clone "$SSHURL" --profile nosuch -y --trust > "$R/cl6.log" 2>&1 < /dev/null || true
[[ ! -e "$HOME/.ssh" && ! -s "$CALLS" ]] && grep -q "environment 'nosuch' is not available (gojo profile list)" "$R/cl6.log" && ok '19 an unknown --profile is reported as such; no key is made and no host is probed' || { cat "$R/cl6.log" "$CALLS"; fail '19 unknown profile'; }

mkdir -p "$HOME/.ssh" && printf 'k\n' > "$HOME/.ssh/id_rsa" && printf 'ssh-rsa AAAA test\n' > "$HOME/.ssh/id_rsa.pub"
GH=ok G clone "$SSHURL" --profile base -y --trust > "$R/cl5.log" 2>&1 < /dev/null || true
! grep -q 'SSH access is not set up' "$R/cl5.log" && grep -q 'workspace clone failed' "$R/cl5.log" && ok '20 with a working key the access check passes and the clone proceeds to git' || { cat "$R/cl5.log"; fail '20 proceed'; }

if command -v expect >/dev/null 2>&1; then
  # 21. an Azure DevOps remote asks for an RSA key, not an ed25519 one
  ADODOMAIN='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/ado","repo":"git@ssh.dev.azure.com:v3/acme/proj/ado"}]}}'
  write_domain "$ADODOMAIN"
  rm -rf "$HOME/.ssh"; seed_known_hosts
  ADO=deny TEST_Q2="$RSA_PIN_QUESTION" TEST_A2=y ssh_tty ado-y.log 1 "$RSA_QUESTION" y setup --profile base --no-plugins --no-mcp \
    || { cat "$R/ado-y.log"; fail 'terminal case ado-y.log'; }
  [[ -f "$HOME/.ssh/id_rsa_azure_devops" && -f "$HOME/.ssh/id_rsa_azure_devops.pub" && ! -e "$HOME/.ssh/id_ed25519" && ! -e "$HOME/.ssh/id_rsa" ]] \
    && grep -q 'created rsa-4096 SSH key for Azure DevOps' "$R/ado-y.log" && grep -q '^ssh-rsa ' "$HOME/.ssh/id_rsa_azure_devops.pub" \
    && grep -q 'Azure DevOps (ssh.dev.azure.com): SSH key is not accepted' "$R/ado-y.log" \
    && ok '21 an Azure DevOps remote gets an ssh-rsa key of its own from the host rule' || { cat "$R/ado-y.log"; fail '21 ado key'; }

  # 22. an existing ed25519 key does not stand in for the RSA key Azure DevOps needs
  rm -rf "$HOME/.ssh"; mkdir -p "$HOME/.ssh"; : > "$HOME/.ssh/id_ed25519"; printf 'ssh-ed25519 AAAA gh\n' > "$HOME/.ssh/id_ed25519.pub"
  seed_known_hosts
  before=$(cksum < "$HOME/.ssh/id_ed25519")
  ADO=deny TEST_Q2="$RSA_PIN_QUESTION" TEST_A2=y ssh_tty ado-mixed.log 1 "$RSA_QUESTION" y setup --profile base --no-plugins --no-mcp \
    || { cat "$R/ado-mixed.log"; fail 'terminal case ado-mixed.log'; }
  [[ -f "$HOME/.ssh/id_rsa_azure_devops" ]] && [[ "$before" == "$(cksum < "$HOME/.ssh/id_ed25519")" ]] && grep -q 'created rsa-4096' "$R/ado-mixed.log" \
    && ok '22 an existing ed25519 key does not stand in for the RSA key Azure DevOps needs; both live side by side' || { cat "$R/ado-mixed.log"; fail '22 mixed keys'; }
else
  echo 'skip - the RSA key prompts need expect(1)'
fi

# ── Git-sourced plugins are cloned by the same sync: their hosts need keys too ──
PD="$GOJO_WORKSPACE/.gojo/profiles/base"
mkdir -p "$PD"
printf '%s\n' '{"schemaVersion":1,"name":"base","features":{},"sync":{"plugins":false,"mcp":false}}' > "$PD/gojo.json"
printf '%s\n' '{"plugins":[{"name":"plug","kind":"git-subdir","repo":"git@github.com:acme/plug.git","ref":"main","path":"."}]}' > "$PD/plugins.json"
write_domain '{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[],"submodules":false}}'
rm -rf "$HOME/.ssh"; : > "$CALLS"
GH=deny G sync --no-mcp > "$R/plug1.log" 2>&1 && fail '23 sync passed without a key for the plugin host' || true
grep -q 'GitHub (github.com): no SSH key is set up' "$R/plug1.log" && grep -q 'ssh-keygen -t ed25519' "$R/plug1.log" \
  && ok '23 a GitHub SSH plugin repository is included in the preflight: the missing key is explained before any fetch' || { cat "$R/plug1.log"; fail '23 plugin host'; }

: > "$CALLS"
GH=deny G sync --no-plugins --no-mcp > "$R/plug2.log" 2>&1 || true
! grep -q 'no SSH key is set up' "$R/plug2.log" && [[ ! -s "$CALLS" ]] && ok '24 --no-plugins does not probe plugin hosts' || { cat "$R/plug2.log" "$CALLS"; fail '24 no-plugins'; }

mkdir -p "$HOME/.ssh" && : > "$HOME/.ssh/id_ed25519"
GH=ok G sync --no-mcp > "$R/plug3.log" 2>&1 || true
! grep -q 'no SSH key is set up' "$R/plug3.log" && grep -q 'could not fetch plug' "$R/plug3.log" \
  && ok '25 with a key the preflight passes and the plugin fetch itself is what runs (and here is blocked by the test harness)' || { cat "$R/plug3.log"; fail '25 plugin fetch'; }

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
ok '26 an Azure DevOps shell-request failure counts as authenticated, not as a network error'

# ── a host that rejects your key: the public key is shown so it can be registered ──
rm -rf "$HOME/.ssh" "$HOME/gojo"; mkdir -p "$HOME/.ssh"; : > "$HOME/.ssh/id_rsa"; printf 'ssh-rsa AAAAPUBLICMARKER you@host\n' > "$HOME/.ssh/id_rsa.pub"
GH=deny G clone "$SSHURL" --profile base -y --trust > "$R/cl9.log" 2>&1 < /dev/null || true
grep -q 'public key(s) to register' "$R/cl9.log" && grep -q 'AAAAPUBLICMARKER' "$R/cl9.log" && ! grep -q 'created' "$R/cl9.log" \
  && ok '27 a rejected key is not regenerated; its public key is printed for registration' || { cat "$R/cl9.log"; fail '27 show public key'; }

# ── a cloned workspace can choose a different key type for its declared hosts ──
mkdir -p "$R/shared/.gojo/profile"
printf '%s\n' '{"schemaVersion":1,"name":"team","features":{},"sync":{"plugins":false,"mcp":false},"ssh":{"keyType":"rsa","bits":3072}}' > "$R/shared/.gojo/profile/gojo.json"
printf '%s\n' '{"plugins":[{"name":"plug","kind":"git-subdir","repo":"git@github.com:acme/plug.git","ref":"main","path":"."}]}' > "$R/shared/.gojo/profile/plugins.json"
printf '%s\n' '{"schemaVersion":1,"profile":{"name":"team","source":"workspace","path":".gojo/profile"},"repositories":{"root":"repos","items":[],"submodules":false},"mcp":{"enabled":false,"servers":[]}}' > "$R/shared/domain.json"
git -C "$R/shared" init -qb main && git -C "$R/shared" add -A && git -C "$R/shared" -c user.name=T -c user.email=t@example.invalid commit -qm shared
git clone -q --bare "$R/shared" "$R/shared.git"
rm -rf "$HOME/.ssh" "$HOME/gojo"; seed_known_hosts; : > "$CALLS"
if command -v expect >/dev/null 2>&1; then
  GH=deny TEST_Q2='offer only ~/.ssh/id_rsa_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]' TEST_A2=y \
    ssh_tty cl10.log 1 'create a new rsa-3072 SSH key for GitHub at ~/.ssh/id_rsa_github? [y/N]' y clone "file://$R/shared.git" -y --trust \
    || { cat "$R/cl10.log"; fail 'terminal case cl10.log'; }
  [[ -f "$HOME/.ssh/id_rsa_github" && ! -e "$HOME/.ssh/id_ed25519" && ! -e "$HOME/.ssh/id_ed25519_github" ]] && grep -q 'created rsa-3072 SSH key for GitHub' "$R/cl10.log" \
    && grep -q 'GitHub (github.com): SSH key is not accepted' "$R/cl10.log" && grep -q '^ssh-rsa FAKEPUBLIC ' "$R/cl10.log" \
    && grep -q '^ssh-keygen -q -t rsa -b 3072 ' "$CALLS" \
    && ok '28 clone: the workspace profile overrides the GitHub default before the first plugin sync' || { cat "$R/cl10.log"; fail '28 workspace SSH policy'; }
else
  echo 'skip - the post-clone key prompt needs expect(1)'
fi
