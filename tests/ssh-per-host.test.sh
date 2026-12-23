#!/bin/bash
# One SSH key per Git provider: GitHub and Azure DevOps each get their own key
# and a marked block at the top of ~/.ssh/config that offers each host only its
# key. Nothing here touches the real ~/.ssh: HOME is a sandbox and ssh and
# ssh-keygen are fakes (the real ssh only parses config files given with -F).
set -euo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
B=$R/bundle
export HOME="$R/home" GOJO_WORKSPACE="$R/ws" GOJO_CONFIG_HOME="$R/cfg" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude"
unset GOJO_PROFILE SSH_AUTH_SOCK
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=file
REAL_SSH=$(command -v ssh || true)
export CALLS="$R/calls" PATH="$R/bin:$PATH"
mkdir -p "$B" "$HOME" "$R/bin" "$GOJO_WORKSPACE"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example} "$B/"
cp -R "$SOURCE/src" "$SOURCE/profiles" "$SOURCE/mcp" "$SOURCE/skills" "$B/"
cp "$SOURCE"/domain*.json "$B/"
# GH / ADO: ok | deny | net. `ssh -G` answers from ~/.ssh/config like the real one.
cat > "$R/bin/ssh" <<'SCRIPT'
#!/bin/sh
echo "ssh $*" >> "$CALLS"
if [ "$1" = "-G" ]; then
  [ -z "${SSH_G_FAIL:-}" ] || exit 255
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
printf 'ssh-%s FAKEPUBLIC-%s %s\n' "$type" "$(basename "$file")" "$comment" > "$file.pub"
chmod 600 "$file"
SCRIPT
chmod +x "$R/bin/ssh" "$R/bin/ssh-keygen"
G() { node "$B/gojo.mjs" "$@"; }
ok() { echo "ok - $1"; }
fail() { echo "not ok - $1"; exit 1; }
git -C "$GOJO_WORKSPACE" init -q .
write_domain() { printf '%s\n' "$1" > "$GOJO_WORKSPACE/domain.json"; }
BOTH='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gh","repo":"git@github.com:acme/gh.git"},{"path":"repos/a/ado","repo":"git@ssh.dev.azure.com:v3/acme/proj/ado"}]}}'
GHONLY='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gh","repo":"git@github.com:acme/gh.git"}]}}'
GITLAB='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/gl","repo":"git@gitlab.example.com:acme/gl.git"}]}}'
SSHDIR="$HOME/.ssh"
CONFIG="$SSHDIR/config"
# GNU stat first: BSD stat rejects -c, but GNU stat accepts -f (filesystem status) and prints something else
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

# Run gojo on a terminal, answering the questions it asks in order:
#   ssh_tty LOG EXPECTED_EXIT "Q1|A1" "Q2|A2" ... -- GOJO_ARGS...   (no pairs: no questions are expected)
ssh_tty() {
  local log=$1 status=$2; shift 2
  local i=0
  while [[ $1 != -- ]]; do i=$((i + 1)); export "TEST_Q$i=${1%%|*}" "TEST_A$i=${1#*|}"; shift; done
  shift
  TEST_BIN="$B/gojo.mjs" TEST_LOG="$R/$log" TEST_EXIT="$status" TEST_N="$i" expect -f - "$@" <<'EXPECT'
set timeout 30
log_user 0
log_file -a -noappend $env(TEST_LOG)
spawn node $env(TEST_BIN) {*}$argv
for {set i 1} {$i <= $env(TEST_N)} {incr i} {
    expect {
        -exact $env(TEST_Q$i) { send -- "$env(TEST_A$i)\r" }
        timeout { exit 8 }
        eof { exit 9 }
    }
}
expect {
    timeout { exit 8 }
    eof {}
}
set result [wait]
if {[llength $result] != 4 || [lindex $result 2] != 0 || [lindex $result 3] != $env(TEST_EXIT)} { exit 10 }
EXPECT
  local n; for n in 1 2 3 4; do unset "TEST_Q$n" "TEST_A$n" 2>/dev/null || true; done
}
reset_ssh() {
  rm -rf "$SSHDIR" "$R/dotfiles"; : > "$CALLS"
  mkdir -p "$SSHDIR"
  for h in github.com ssh.github.com ssh.dev.azure.com vs-ssh.visualstudio.com; do printf '%s AAAAFAKE\n' "$h" >> "$SSHDIR/known_hosts"; done
}

# ── unit: the block text, parsing, and a config that starts with global options ──
node --input-type=module -e "
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addPinBlocks, parsePins } from '$B/src/ssh/config.mjs';
import { sshHostsOf, sshKeyTargets } from '$B/src/ssh.mjs';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-pin-'));
const remotes = sshHostsOf(['git@github.com:a/b', 'git@ssh.dev.azure.com:v3/o/p/r', 'git@gitlab.example.com:a/b']);
const targets = sshKeyTargets(undefined, remotes);
assert.deepEqual(targets.map((t) => [t.id, t.name, t.pin]), [['github', 'id_ed25519_github', true], ['azure-devops', 'id_rsa_azure_devops', true], ['generic', 'id_ed25519', false]]);
assert.deepEqual(targets.find((t) => t.id === 'azure-devops').policy, { keyType: 'rsa', bits: 4096 });
// the generic key does not stand in for a provider key, and an environment ssh block still applies per provider
assert.deepEqual(sshKeyTargets({ keyType: 'rsa', bits: 3072 }, sshHostsOf(['git@github.com:a/b'])).map((t) => t.name), ['id_rsa_github']);
assert.deepEqual(sshKeyTargets(undefined, []), []);
assert.deepEqual(sshKeyTargets({ keyType: 'rsa' }, []).map((t) => [t.id, t.name]), [['generic', 'id_rsa']]);
fs.mkdirSync(path.join(home, '.ssh'));
fs.writeFileSync(path.join(home, '.ssh', 'config'), 'AddKeysToAgent yes\n\nHost work\n  User me\n', { mode: 0o600 });
const r = addPinBlocks(targets.filter((t) => t.pin), { home });
assert.deepEqual(r.added.map((t) => t.id), ['github', 'azure-devops']);
const text = fs.readFileSync(path.join(home, '.ssh', 'config'), 'utf8');
assert.deepEqual([...parsePins(text)], [['github', 'id_ed25519_github'], ['azure-devops', 'id_rsa_azure_devops']]);
assert.ok(text.endsWith('# <<< gojo ssh azure-devops <<<\n\nAddKeysToAgent yes\n\nHost work\n  User me\n'));
assert.deepEqual(addPinBlocks(targets.filter((t) => t.pin), { home }).added, [], 'a block that exists is never added twice');
fs.rmSync(home, { recursive: true, force: true });
"
ok '1 key targets: one key per provider, a generic key only for other hosts; blocks are added above the existing config and only once'

# ── both providers in one run: two keys, two blocks, exact text ──
write_domain "$BOTH"
if command -v expect >/dev/null 2>&1; then
reset_ssh
GH=deny ADO=deny ssh_tty both.log 1 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/both.log"; fail 'terminal case both.log'; }
[[ -f "$SSHDIR/id_ed25519_github" && -f "$SSHDIR/id_ed25519_github.pub" && -f "$SSHDIR/id_rsa_azure_devops" && -f "$SSHDIR/id_rsa_azure_devops.pub" \
  && ! -e "$SSHDIR/id_rsa" && ! -e "$SSHDIR/id_ed25519" ]] \
  && grep -q 'created ed25519 SSH key for GitHub' "$R/both.log" && grep -q 'created rsa-4096 SSH key for Azure DevOps' "$R/both.log" \
  && grep -q 'FAKEPUBLIC-id_ed25519_github' "$R/both.log" && grep -q 'FAKEPUBLIC-id_rsa_azure_devops' "$R/both.log" \
  && grep -q 'github.com/settings/ssh/new' "$R/both.log" && grep -q '_usersSettings/keys' "$R/both.log" \
  && ok '2 init/setup with both providers creates a key for each and prints each public key with where to register it' || { cat "$R/both.log"; fail '2 both keys'; }
cat > "$R/expected-config" <<'TEXT'
# >>> gojo ssh github >>>
Host github.com ssh.github.com
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes
Host *
# <<< gojo ssh github <<<
# >>> gojo ssh azure-devops >>>
Host ssh.dev.azure.com vs-ssh.visualstudio.com
  IdentityFile ~/.ssh/id_rsa_azure_devops
  IdentitiesOnly yes
Host *
# <<< gojo ssh azure-devops <<<
TEXT
diff "$R/expected-config" "$CONFIG" > "$R/config.diff" && [[ $(mode_of "$CONFIG") == 600 ]] \
  && ok '3 ~/.ssh/config gets one block per provider: each host is offered only its own key (IdentitiesOnly)' || { cat "$R/config.diff"; fail '3 config text'; }
else
  echo 'skip - the SSH key prompts need expect(1)'
fi

if command -v expect >/dev/null 2>&1; then
# answering the questions: one per key, then one for the config entries of both providers
reset_ssh
GH=deny ADO=deny ssh_tty ask3.log 1 \
  'create a new ed25519 SSH key for GitHub at ~/.ssh/id_ed25519_github? [y/N]|y' \
  'create a new rsa-4096 SSH key for Azure DevOps at ~/.ssh/id_rsa_azure_devops? [y/N]|y' \
  'offer each key only to its own hosts (github.com: ~/.ssh/id_ed25519_github, ssh.dev.azure.com: ~/.ssh/id_rsa_azure_devops), by adding them to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/ask3.log"; fail 'terminal case ask3.log'; }
diff "$R/expected-config" "$CONFIG" > "$R/config.diff" \
  && ok '2b init/setup asks once per key and once for the config entries, and the answers give the same files as --create-ssh-key' || { cat "$R/config.diff"; fail '2b questions'; }
fi

# the generated file means what we say it means, according to the real ssh parser
real_g() { "$REAL_SSH" -F "$CONFIG" -G "$1" 2>/dev/null; }
if [[ -n $REAL_SSH && -f $CONFIG ]]; then
  gh=$(real_g github.com | grep -i '^identityfile ' | sed 's/^identityfile //')
  ado=$(real_g ssh.dev.azure.com | grep -i '^identityfile ' | sed 's/^identityfile //')
  other=$(real_g example.com | grep -ci '^identityfile ' || true)
  [[ "$gh" == "~/.ssh/id_ed25519_github" && "$ado" == "~/.ssh/id_rsa_azure_devops" && "$other" -ge 1 ]] \
    && real_g github.com | grep -qi '^identitiesonly yes' \
    && ! real_g example.com | grep -q 'id_ed25519_github' \
    && ok '4 the real ssh offers github.com only the GitHub key and Azure DevOps only its key; other hosts are untouched' || { echo "gh=$gh ado=$ado other=$other"; fail '4 real ssh'; }
else
  echo 'skip - no ssh client or no config to check with the real parser'
fi

if command -v expect >/dev/null 2>&1; then
# ── an existing config: kept byte for byte below the blocks, mode kept, one backup ──
reset_ssh; mkdir -p "$SSHDIR"
printf 'AddKeysToAgent yes\n\nHost work\n  HostName work.example.com\n  User me\n' > "$CONFIG"; chmod 640 "$CONFIG"
cp "$CONFIG" "$R/config.orig"
GH=deny ADO=deny ssh_tty keep.log 1 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/keep.log"; fail 'terminal case keep.log'; }
[[ $(head -1 "$CONFIG") == '# >>> gojo ssh github >>>' ]] && [[ $(mode_of "$CONFIG") == 640 ]] \
  && tail -n +"$(( $(wc -l < "$R/expected-config") + 2 ))" "$CONFIG" | cmp -s - "$R/config.orig" \
  && cmp -s "$SSHDIR/config.gojo-backup" "$R/config.orig" \
  && ok '5 an existing ~/.ssh/config is kept exactly below the new blocks, keeps its mode, and is backed up once' || { cat "$CONFIG"; fail '5 keep config'; }
if [[ -n $REAL_SSH ]]; then
  real_g github.com | grep -qi '^addkeystoagent true' && real_g example.com | grep -qi '^addkeystoagent true' \
    && real_g work | grep -qi '^user me' \
    && ok '6 global options that open the file still apply to every host, including the pinned ones' || fail '6 globals swallowed'
fi

# ── a second run changes nothing ──
before=$(cksum "$CONFIG" "$SSHDIR/id_ed25519_github" "$SSHDIR/id_rsa_azure_devops")
: > "$CALLS"
GH=ok ADO=ok ssh_tty again.log 0 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/again.log"; fail 'terminal case again.log'; }
[[ "$before" == "$(cksum "$CONFIG" "$SSHDIR/id_ed25519_github" "$SSHDIR/id_rsa_azure_devops")" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && ok '7 a second run keeps the keys and the config as they are' || { cat "$R/again.log"; fail '7 idempotent'; }

# ── a host the user's own config already gives a key is left alone ──
reset_ssh; mkdir -p "$SSHDIR"
printf 'Host github.com\n  IdentityFile ~/.ssh/work_gh\n  IdentitiesOnly yes\n' > "$CONFIG"
cp "$CONFIG" "$R/config.orig"
GH=ok ADO=deny ssh_tty pinned.log 1 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/pinned.log"; fail 'terminal case pinned.log'; }
[[ ! -e "$SSHDIR/id_ed25519_github" && -f "$SSHDIR/id_rsa_azure_devops" ]] && grep -q 'github.com already uses ~/.ssh/work_gh from your ssh config' "$R/pinned.log" \
  && ! grep -q 'gojo ssh github' "$CONFIG" && grep -q 'gojo ssh azure-devops' "$CONFIG" \
  && ok '8 a host the user already pinned keeps its key: no key or block is made for it, the other provider still is' || { cat "$R/pinned.log" "$CONFIG"; fail '8 user pinned'; }

# ── a symlinked config (dotfile managers) stays a symlink; the real file is updated ──
reset_ssh; mkdir -p "$SSHDIR" "$R/dotfiles"
printf 'Host work\n  User me\n' > "$R/dotfiles/ssh_config"
ln -s "$R/dotfiles/ssh_config" "$CONFIG"
GH=deny ADO=deny ssh_tty link.log 1 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/link.log"; fail 'terminal case link.log'; }
[[ -L "$CONFIG" ]] && grep -q 'gojo ssh github' "$R/dotfiles/ssh_config" && grep -q 'Host work' "$R/dotfiles/ssh_config" \
  && ok '9 a symlinked ~/.ssh/config is followed, not replaced' || { cat "$R/link.log"; fail '9 symlink'; }

# ── questions: each key and each pin is asked, and the defaults are no ──
write_domain "$GHONLY"
reset_ssh
GH=deny ssh_tty ask.log 1 \
  'create a new ed25519 SSH key for GitHub at ~/.ssh/id_ed25519_github? [y/N]|y' \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/ask.log"; fail 'terminal case ask.log'; }
[[ -f "$SSHDIR/id_ed25519_github" && ! -e "$CONFIG" ]] && grep -q 'to do it yourself, add to ~/.ssh/config' "$R/ask.log" \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519_github' "$R/ask.log" \
  && grep -q 'id_ed25519_github exists, but ssh is not told to offer it to github.com' "$R/ask.log" \
  && ok '10 declining the pin keeps ~/.ssh/config untouched, prints the lines to add, and the access check says the key is not offered' || { cat "$R/ask.log"; fail '10 decline pin'; }

# ... and a later run with the key present offers only the pin
GH=deny ssh_tty ask2.log 1 \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/ask2.log"; fail 'terminal case ask2.log'; }
grep -q 'gojo ssh github' "$CONFIG" && ! grep -q 'created' "$R/ask2.log" \
  && ok '11 with the key already there, only the config entry is offered' || { cat "$R/ask2.log"; fail '11 pin only'; }

# ── ssh cannot read the configuration: nothing is changed ──
reset_ssh
SSH_G_FAIL=1 GH=deny ssh_tty badcfg.log 1 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/badcfg.log"; fail 'terminal case badcfg.log'; }
[[ ! -e "$SSHDIR/id_ed25519_github" && ! -e "$CONFIG" ]] && grep -q 'could not read your ssh configuration' "$R/badcfg.log" \
  && ok '12 when ssh -G fails, no key is created and ~/.ssh/config is not touched' || { cat "$R/badcfg.log"; fail '12 ssh -G failed'; }

# ── other hosts keep the single generic key and no config entry ──
write_domain "$GITLAB"
reset_ssh
GH=ok ADO=ok ssh_tty gl.log 0 -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/gl.log"; fail 'terminal case gl.log'; }
[[ -f "$SSHDIR/id_ed25519" && ! -e "$CONFIG" ]] && grep -q 'created ed25519 SSH key for profile base' "$R/gl.log" \
  && ok '13 a host without a provider rule gets the generic ~/.ssh/id_ed25519 and no config entry' || { cat "$R/gl.log"; fail '13 generic'; }
else
  echo 'skip - the remaining SSH key prompts need expect(1)'
fi

# ── gojo init in a folder that holds a GitHub checkout and an Azure DevOps checkout ──
if command -v expect >/dev/null 2>&1; then
reset_ssh
PROJ="$R/proj"; mkdir -p "$PROJ/gh" "$PROJ/ado"
git -C "$PROJ/gh" init -q && git -C "$PROJ/gh" remote add origin git@github.com:acme/gh.git
git -C "$PROJ/ado" init -q && git -C "$PROJ/ado" remote add origin git@ssh.dev.azure.com:v3/acme/proj/ado
(cd "$PROJ" && GH=deny ADO=deny ssh_tty init.log 1 -- init --repos --team shop --create-ssh-key --no-plugins --no-mcp) \
  || { cat "$R/init.log"; fail 'terminal case init.log'; }
grep -q 'git@github.com:acme/gh.git' "$PROJ/domain.json" && grep -q 'git@ssh.dev.azure.com:v3/acme/proj/ado' "$PROJ/domain.json" \
  && diff "$R/expected-config" "$CONFIG" > "$R/config.diff" \
  && [[ -f "$SSHDIR/id_ed25519_github" && -f "$SSHDIR/id_rsa_azure_devops" && ! -e "$SSHDIR/id_rsa" ]] \
  && ok '18 gojo init with GitHub and Azure DevOps checkouts sets up both: a key for each and ssh config that offers each host only its key' || { cat "$R/init.log" "$R/config.diff"; fail '18 init both'; }
fi

# ── no terminal ──
write_domain "$BOTH"
reset_ssh
GH=deny ADO=deny G setup --profile base -y --no-plugins --no-mcp > "$R/nt1.log" 2>&1 < /dev/null && fail '14 setup passed without keys' || true
[[ ! -e "$SSHDIR/id_ed25519_github" && ! -e "$SSHDIR/id_rsa_azure_devops" && ! -e "$CONFIG" ]] \
  && grep -q 'ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519_github' "$R/nt1.log" && grep -q 'ssh-keygen -t rsa -b 4096 -f ~/.ssh/id_rsa_azure_devops' "$R/nt1.log" \
  && grep -q 'IdentityFile ~/.ssh/id_rsa_azure_devops' "$R/nt1.log" \
  && ok '14 without a terminal nothing is created or written; each host report names its key and the config lines' || { cat "$R/nt1.log"; fail '14 no terminal'; }

# keys made ahead of time, no terminal: --create-ssh-key may add the config entries (no passphrase is involved)
mkdir -p "$SSHDIR"
for k in id_ed25519_github id_rsa_azure_devops; do printf 'k\n' > "$SSHDIR/$k"; printf 'ssh-x AAAA %s\n' "$k" > "$SSHDIR/$k.pub"; done
GH=ok ADO=ok G setup --profile base --create-ssh-key --no-plugins --no-mcp > "$R/nt2.log" 2>&1 < /dev/null || true
! grep -Fq 'needs a terminal' "$R/nt2.log" && grep -q 'gojo ssh github' "$CONFIG" && grep -q 'gojo ssh azure-devops' "$CONFIG" \
  && ok '15 --create-ssh-key without a terminal still pins keys that already exist' || { cat "$R/nt2.log"; fail '15 pin without tty'; }

# keys present but not pinned and no flag: the config is left alone and the host report says how to pin
rm -f "$CONFIG"
GH=deny ADO=deny G setup --profile base -y --no-plugins --no-mcp > "$R/nt3.log" 2>&1 < /dev/null && fail '16 setup passed' || true
[[ ! -e "$CONFIG" ]] && grep -q 'id_ed25519_github exists, but ssh is not told to offer it to github.com' "$R/nt3.log" \
  && grep -q 'id_rsa_azure_devops exists, but ssh is not told to offer it to ssh.dev.azure.com' "$R/nt3.log" \
  && ok '16 an unpinned key without consent changes nothing; the report names the pin' || { cat "$R/nt3.log"; fail '16 unpinned report'; }

# a pinned key the host rejects: show that key (not every key on the machine) to register
printf 'ssh-rsa AAAAOTHER other@host\n' > "$SSHDIR/id_rsa.pub"; : > "$SSHDIR/id_rsa"
G setup --profile base --create-ssh-key --no-plugins --no-mcp > /dev/null 2>&1 < /dev/null || true
GH=deny ADO=deny G sync --no-plugins --no-mcp > "$R/nt4.log" 2>&1 || true
grep -q 'id_ed25519_github.pub' "$R/nt4.log" && grep -q 'id_rsa_azure_devops.pub' "$R/nt4.log" && ! grep -q 'AAAAOTHER' "$R/nt4.log" \
  && ok '17 a rejected provider key is shown by itself for registration, not every key on the machine' || { cat "$R/nt4.log"; fail '17 show own key'; }
