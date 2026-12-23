#!/bin/bash
# Reuse the keys that are already on the machine, and make a pin exclusive.
#
# An existing ~/.ssh/id_ed25519 (GitHub) or id_rsa (Azure DevOps) is pinned as
# it is instead of creating another key. When another ssh config entry (or an
# Included file) still offers its key to a pinned host, gojo shows the line and
# edits only that entry after a yes, keeping a backup. HOME is a sandbox; ssh
# and ssh-keygen are fakes (`ssh -G` is answered by the real parser when there
# is one, so Host negations, Include and Match mean what OpenSSH says).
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
export REAL_SSH
export CALLS="$R/calls" PATH="$R/bin:$PATH"
mkdir -p "$B" "$HOME" "$R/bin" "$GOJO_WORKSPACE"
cp "$SOURCE"/{gojo.mjs,package.json,.env.example} "$B/"
cp -R "$SOURCE/src" "$SOURCE/profiles" "$SOURCE/mcp" "$SOURCE/skills" "$B/"
cp "$SOURCE"/domain*.json "$B/"
cat > "$R/bin/ssh" <<'SCRIPT'
#!/bin/sh
echo "ssh $*" >> "$CALLS"
if [ "$1" = "-G" ]; then
  if [ -n "$REAL_SSH" ] && [ -f "$HOME/.ssh/config" ]; then
    exec "$REAL_SSH" -F "$HOME/.ssh/config" -G "$2" 2>/dev/null
  fi
  for f in id_rsa id_ecdsa id_ecdsa_sk id_ed25519 id_ed25519_sk id_xmss; do echo "identityfile ~/.ssh/$f"; done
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
printf 'ssh-%s FAKEPUBLIC %s\n' "$type" "$comment" > "$file.pub"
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
ADOONLY='{"schemaVersion":1,"profile":"base","repositories":{"root":"repos","items":[{"path":"repos/a/ado","repo":"git@ssh.dev.azure.com:v3/acme/proj/ado"}]}}'
SSHDIR="$HOME/.ssh"
CONFIG="$SSHDIR/config"
# key NAME TYPE - an existing key of the user's, never one gojo created
key() { printf 'PRIVATE-%s\n' "$1" > "$SSHDIR/$1"; printf '%s AAAA-%s user@host\n' "$2" "$1" > "$SSHDIR/$1.pub"; }
real_g() { "$REAL_SSH" -F "$CONFIG" -G "$1" 2>/dev/null; }
assert_real_config() {
  [[ -n $REAL_SSH ]] || return 0
  local host
  for host in "$@"; do
    "$REAL_SSH" -F "$CONFIG" -G "$host" > "$R/ssh-g.out" 2> "$R/ssh-g.err" \
      || { cat "$R/ssh-g.err" "$CONFIG"; fail "real ssh rejected the config for $host"; }
  done
}
mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

ssh_tty() { # LOG EXPECTED_EXIT "Q|A" ... -- GOJO_ARGS...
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
  local n; for n in 1 2 3 4 5; do unset "TEST_Q$n" "TEST_A$n" 2>/dev/null || true; done
}
reset_ssh() {
  rm -rf "$SSHDIR" "$GOJO_STATE_DIR/ssh-config-backups"; mkdir -p "$SSHDIR"; : > "$CALLS"
  for h in github.com ssh.github.com ssh.dev.azure.com vs-ssh.visualstudio.com; do printf '%s AAAAFAKE\n' "$h" >> "$SSHDIR/known_hosts"; done
}
EDIT_QUESTION='edit only these entries so each pinned host is offered just its own key? (a backup is kept) [y/N]'

# ── unit: Host patterns, Include files and the exclusion plan ──
node --input-type=module -e "
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostMatches, readConfigTree, identityEntries, configuredIdentities, planIdentityExclusion, applyIdentityExclusion } from '$B/src/ssh/entries.mjs';
assert.equal(hostMatches(['*'], 'github.com'), true);
assert.equal(hostMatches(['*', '!github.com'], 'github.com'), false);
assert.equal(hostMatches(['*', '!github.com'], 'gitlab.com'), true);
assert.equal(hostMatches(['github.com', 'ssh.github.com'], 'ssh.github.com'), true);
assert.equal(hostMatches(['git*.example.com'], 'gitlab.example.com'), true);
assert.equal(hostMatches(['work'], 'github.com'), false);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-entries-'));
fs.mkdirSync(path.join(home, '.ssh', 'conf.d'), { recursive: true });
fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Include conf.d/*.conf # shared files\n\nHost * # the usual key\n  IdentityFile ~/.ssh/id_ed25519\n');
fs.writeFileSync(path.join(home, '.ssh', 'conf.d', 'work.conf'), 'Host github.com\n  IdentityFile ~/.ssh/id_work\n\nMatch host ssh.dev.azure.com\n  IdentityFile ~/.ssh/id_rsa\n');
const tree = readConfigTree({ home });
assert.equal(tree.length, 2, 'the Include file is read too');
assert.deepEqual(configuredIdentities('github.com', { home }).map((e) => [path.basename(e.file), e.line]), [['config', 4], ['work.conf', 2]]);
assert.equal(identityEntries('ssh.dev.azure.com', { home }).some((e) => e.kind === 'match'), true);
const star = identityEntries('github.com', { home }).filter((e) => e.patterns.includes('*'));
const plan = planIdentityExclusion(star, ['github.com', 'ssh.github.com']);
assert.deepEqual(plan.edits[0].append, ['# gojo: github.com ssh.github.com have their own key; this one is for the other hosts', 'Host * !github.com !ssh.github.com', '  IdentityFile ~/.ssh/id_ed25519']);
assert.deepEqual(plan.skipped, []);
const literal = planIdentityExclusion(identityEntries('github.com', { home }).filter((e) => e.patterns.includes('github.com')), ['github.com', 'ssh.github.com']);
assert.deepEqual(literal.edits[0].append, [], 'a Host line that names only the pinned hosts needs no replacement block');
const match = planIdentityExclusion(identityEntries('ssh.dev.azure.com', { home }).filter((e) => e.kind === 'match'), ['ssh.dev.azure.com']);
assert.equal(match.edits.length, 0);
assert.equal(match.skipped.length, 1, 'a Match block is reported, never edited');
const applied = applyIdentityExclusion(plan, { home });
const configFile = path.join(home, '.ssh', 'config');
const workFile = path.join(home, '.ssh', 'conf.d', 'work.conf');
const text = fs.readFileSync(configFile, 'utf8');
assert.ok(text.includes('# gojo: IdentityFile ~/.ssh/id_ed25519'));
assert.ok(text.endsWith('Host * !github.com !ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519\n'));
assert.ok(!text.includes('Host * # the usual key !github.com'), 'a trailing Host comment cannot swallow the generated negations');
const backup = applied.backups.get(configFile);
assert.ok(backup && backup.startsWith(path.join(process.env.GOJO_STATE_DIR, 'ssh-config-backups')), 'the backup is outside every ssh Include glob');
assert.ok(!fs.existsSync(configFile + '.gojo-backup'));
assert.ok(!fs.readFileSync(backup, 'utf8').includes('# gojo:'));
const second = applyIdentityExclusion(planIdentityExclusion(identityEntries('github.com', { home }), ['github.com']), { home });
assert.deepEqual(second.changed, [workFile], 'the second plan touches only the still-active Included identity');
assert.equal(fs.readFileSync(configFile, 'utf8'), text, 'the second plan leaves the first edited file byte for byte unchanged');
for (const file of [configFile, workFile]) assert.ok(!fs.readFileSync(file, 'utf8').includes('# gojo: # gojo:'), 'a comment is never commented twice');

const conditionalHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gojo-conditional-include-'));
fs.mkdirSync(path.join(conditionalHome, '.ssh', 'conf.d'), { recursive: true });
fs.writeFileSync(path.join(conditionalHome, '.ssh', 'config'), 'Host github.com\n  Include conf.d/key.conf\n');
fs.writeFileSync(path.join(conditionalHome, '.ssh', 'conf.d', 'key.conf'), '  IdentityFile ~/.ssh/id_work\nHost gitlab.example.com\n  IdentityFile ~/.ssh/id_never\n');
assert.deepEqual(configuredIdentities('github.com', { home: conditionalHome }).map((e) => e.conditional), [true]);
assert.deepEqual(configuredIdentities('gitlab.example.com', { home: conditionalHome }), [], 'an Include under Host github.com is not unconditional');
const conditional = planIdentityExclusion(identityEntries('github.com', { home: conditionalHome }), ['github.com']);
assert.equal(conditional.edits.length, 0);
assert.match(conditional.skipped[0].reason, /Include inside a Host or Match/);
fs.rmSync(conditionalHome, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
"
ok '1 Host patterns and Include files are parsed; the plan negates wildcards, drops literal hosts and refuses Match blocks'

if command -v expect >/dev/null 2>&1; then
# ── an existing generic key is reused for GitHub: no new key, no keygen ──
write_domain "$GHONLY"
reset_ssh
key id_ed25519 ssh-ed25519
before=$(cksum "$SSHDIR/id_ed25519")
GH=deny ssh_tty reuse-gh.log 1 \
  'offer only ~/.ssh/id_ed25519 to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/reuse-gh.log"; fail 'terminal case reuse-gh.log'; }
[[ -f "$SSHDIR/id_ed25519" && ! -e "$SSHDIR/id_ed25519_github" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && grep -q 'GitHub: using ~/.ssh/id_ed25519 (it already exists); no new key is needed' "$R/reuse-gh.log" \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" \
  && ok '2 GitHub reuses the existing ~/.ssh/id_ed25519: nothing is generated, the pin names that key' || { cat "$R/reuse-gh.log" "$CONFIG" "$CALLS"; fail '2 reuse github'; }
[[ "$before" == "$(cksum "$SSHDIR/id_ed25519")" ]] && ok '2 the reused key file is untouched by the setup run' || fail '2 key modified'

# ── Azure DevOps reuses an existing RSA key, not an ed25519 one ──
write_domain "$BOTH"
reset_ssh
key id_rsa ssh-rsa
key id_ed25519 ssh-ed25519
GH=deny ADO=deny ssh_tty reuse-both.log 1 \
  'offer each key only to its own hosts (github.com: ~/.ssh/id_ed25519, ssh.dev.azure.com: ~/.ssh/id_rsa), by adding them to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/reuse-both.log"; fail 'terminal case reuse-both.log'; }
[[ ! -e "$SSHDIR/id_ed25519_github" && ! -e "$SSHDIR/id_rsa_azure_devops" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && grep -A1 '^Host github.com' "$CONFIG" | grep -q 'id_ed25519$' \
  && grep -A1 '^Host ssh.dev.azure.com' "$CONFIG" | grep -q 'id_rsa$' \
  && ok '3 both providers reuse the keys that are already there: one pin question, no key created' || { cat "$R/reuse-both.log" "$CONFIG"; fail '3 reuse both'; }

# ── no terminal: --create-ssh-key still only pins, because no key is needed ──
reset_ssh
key id_rsa ssh-rsa
key id_ed25519 ssh-ed25519
GH=ok ADO=ok G setup --profile base --create-ssh-key --no-plugins --no-mcp > "$R/reuse-nt.log" 2>&1 < /dev/null || true
! grep -Fq 'needs a terminal' "$R/reuse-nt.log" && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && grep -q 'gojo ssh github' "$CONFIG" && grep -q 'gojo ssh azure-devops' "$CONFIG" \
  && ok '4 without a terminal the existing keys are pinned; no key is created, so no terminal is needed' || { cat "$R/reuse-nt.log" "$CALLS"; fail '4 reuse non-tty'; }

# ── exclusivity: another Host * entry stops offering its key to github.com ──
write_domain "$GHONLY"
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
printf 'Host *\n  IdentityFile ~/.ssh/id_ed25519\n  AddKeysToAgent yes\n' > "$CONFIG"
GH=deny ssh_tty excl.log 1 \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/excl.log"; fail 'terminal case excl.log'; }
grep -q '^# gojo: IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" \
  && grep -q '^Host \* !github.com !ssh.github.com$' "$CONFIG" \
  && grep -q '^  AddKeysToAgent yes$' "$CONFIG" \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519' "$SSHDIR/config.gojo-backup" \
  && grep -q 'backup: .*ssh-config-backups/' "$R/excl.log" \
  && ! grep -q 'still offered' "$R/excl.log" \
  && ok '5 the other entry keeps its key for other hosts only: the line is commented, a negated block is added, a backup is kept' || { cat "$CONFIG" "$R/excl.log"; fail '5 exclusive edit'; }
if [[ -n $REAL_SSH ]]; then
  gh=$(real_g github.com | grep -i '^identityfile ' | sed 's/^identityfile //')
  gl=$(real_g gitlab.example.com | grep -i '^identityfile ' | sed 's/^identityfile //')
  [[ "$gh" == "~/.ssh/id_ed25519_github" && "$gl" == "~/.ssh/id_ed25519" ]] \
    && real_g github.com | grep -qi '^addkeystoagent true' \
    && ok '6 the real ssh now offers github.com only its own key, other hosts keep theirs, and the entry’s other options still apply' || { echo "gh=$gh gl=$gl"; fail '6 real ssh exclusive'; }
fi

# ── declining the edit leaves the other entry exactly as it was ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
printf 'Host *\n  IdentityFile ~/.ssh/id_ed25519\n' > "$CONFIG"
GH=deny ssh_tty excl-no.log 1 \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  "$EDIT_QUESTION|" \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/excl-no.log"; fail 'terminal case excl-no.log'; }
grep -q '^  IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" && ! grep -q '!github.com' "$CONFIG" \
  && grep -q 'github.com is still offered ~/.ssh/id_ed25519 by other entries in your ssh config' "$R/excl-no.log" \
  && ok '7 a blank answer changes nothing in the other entry and the warning says what is still offered' || { cat "$CONFIG" "$R/excl-no.log"; fail '7 decline edit'; }

# ── the offending entry lives in an Included file: that file is edited ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
mkdir -p "$SSHDIR/conf.d"
printf 'Include conf.d/*.conf\n' > "$CONFIG"
printf 'Host github.com\n  IdentityFile ~/.ssh/id_ed25519\n' > "$SSHDIR/conf.d/work.conf"
GH=deny ssh_tty excl-inc.log 1 \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/excl-inc.log"; fail 'terminal case excl-inc.log'; }
grep -q '^# gojo: IdentityFile ~/.ssh/id_ed25519$' "$SSHDIR/conf.d/work.conf" \
  && [[ $(grep -c '^Host ' "$SSHDIR/conf.d/work.conf") == 1 ]] \
  && [[ ! -e "$SSHDIR/conf.d/work.conf.gojo-backup" ]] \
  && find "$GOJO_STATE_DIR/ssh-config-backups" -type f -name 'work.conf-*.gojo-backup' | grep -q . \
  && grep -q 'backup: .*ssh-config-backups/' "$R/excl-inc.log" \
  && ! grep -q '!github.com' "$CONFIG" \
  && ok '8 an entry in an Include file is edited there, with its backup in gojo state; a Host that names only the pinned hosts gets no new block' || { cat "$SSHDIR/conf.d/work.conf" "$CONFIG"; fail '8 include edit'; }
if [[ -n $REAL_SSH ]]; then
  [[ $(real_g github.com | grep -i '^identityfile ' | sed 's/^identityfile //') == "~/.ssh/id_ed25519_github" ]] \
    && ok '9 the real ssh confirms the Included entry no longer offers its key to github.com' || fail '9 real ssh include'
fi

# ── a Match block is reported, not edited ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
printf 'Match host github.com\n  IdentityFile ~/.ssh/id_ed25519\n' > "$CONFIG"
GH=deny ssh_tty excl-match.log 1 \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/excl-match.log"; fail 'terminal case excl-match.log'; }
grep -q '^  IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" && grep -q 'still offered' "$R/excl-match.log" \
  && ok '10 a Match block is left untouched and the warning stays' || { cat "$CONFIG" "$R/excl-match.log"; fail '10 match block'; }

# ── several existing keys: the user picks which one a provider uses ──
reset_ssh
key id_personal ssh-ed25519
key id_work ssh-ed25519
GH=deny ssh_tty pick.log 1 \
  'which key should GitHub use? [~/.ssh/id_personal]|2' \
  'offer only ~/.ssh/id_work to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/pick.log"; fail 'terminal case pick.log'; }
[[ ! -e "$SSHDIR/id_ed25519_github" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && grep -q 'IdentityFile ~/.ssh/id_work$' "$CONFIG" \
  && ok '11 with several existing keys the user chooses one and it is pinned; no key is created' || { cat "$R/pick.log" "$CONFIG"; fail '11 choose key'; }

# ── no suitable key at all: a dedicated one is still proposed ──
reset_ssh
GH=deny ssh_tty fresh.log 1 \
  'create a new ed25519 SSH key for GitHub at ~/.ssh/id_ed25519_github? [y/N]|y' \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/fresh.log"; fail 'terminal case fresh.log'; }
[[ -f "$SSHDIR/id_ed25519_github" ]] && grep -q 'created ed25519 SSH key for GitHub' "$R/fresh.log" \
  && ok '12 a machine with no usable key still gets a dedicated one, after a yes' || { cat "$R/fresh.log"; fail '12 fresh key'; }
  # ── already pinned on an earlier run: the exclusive edit is still offered ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
printf '# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n\nHost *\n  IdentityFile ~/.ssh/id_ed25519\n' > "$CONFIG"
GH=ok ssh_tty already.log 0 \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/already.log"; fail 'terminal case already.log'; }
grep -q '^# gojo: IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && [[ $(grep -c 'gojo ssh github >>>' "$CONFIG") == 1 ]] && ! grep -q 'still offered' "$R/already.log" \
  && ok '13 a setup that is already pinned creates nothing and still offers to stop the other entry offering its key' || { cat "$CONFIG" "$R/already.log"; fail '13 already pinned'; }

# ── quoted IdentityFile tokens survive the edit and real ssh accepts every host ──
write_domain "$GHONLY"
reset_ssh
key id_ed25519_github ssh-ed25519
key 'my key' ssh-ed25519
printf '# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n\nHost *\n  IdentityFile "~/.ssh/my key"\n' > "$CONFIG"
chmod 640 "$CONFIG"
GH=ok ssh_tty quoted.log 0 \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/quoted.log"; fail 'terminal case quoted.log'; }
grep -q '^# gojo: IdentityFile "~/.ssh/my key"$' "$CONFIG" \
  && grep -q '^  IdentityFile "~/.ssh/my key"$' "$CONFIG" \
  && [[ $(mode_of "$CONFIG") == 640 ]] \
  && ok '14 a quoted IdentityFile with spaces keeps its quotes and the edited file keeps its mode' || { cat "$CONFIG" "$R/quoted.log"; fail '14 quoted identity'; }
assert_real_config github.com ssh.github.com gitlab.example.com
if [[ -n $REAL_SSH ]]; then
  [[ $(real_g github.com | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_ed25519_github' ]] \
    && [[ $(real_g gitlab.example.com | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/my key' ]] \
    && ok '14 real ssh parses the quoted path for every host and offers it only to other hosts' || fail '14 real ssh quoted identity'
fi

# ── one offending entry shared by both providers is planned once, for all hosts ──
write_domain "$BOTH"
reset_ssh
key id_ed25519 ssh-ed25519
key id_rsa_extra ssh-rsa
key id_ed25519_github ssh-ed25519
key id_rsa_azure_devops ssh-rsa
printf '# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n# >>> gojo ssh azure-devops >>>\nHost ssh.dev.azure.com vs-ssh.visualstudio.com\n  IdentityFile ~/.ssh/id_rsa_azure_devops\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh azure-devops <<<\n\nHost * # the usual key\n  IdentityFile ~/.ssh/id_ed25519\nHost vs-ssh.visualstudio.com\n  IdentityFile ~/.ssh/id_rsa_extra\n' > "$CONFIG"
GH=ok ADO=ok ssh_tty shared.log 0 \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/shared.log"; fail 'terminal case shared.log'; }
[[ $(grep -c '^# gojo: IdentityFile ~/.ssh/id_ed25519$' "$CONFIG") == 1 ]] \
  && [[ $(grep -c '^Host \* !github.com !ssh.github.com !ssh.dev.azure.com !vs-ssh.visualstudio.com$' "$CONFIG") == 1 ]] \
  && grep -q '^# gojo: IdentityFile ~/.ssh/id_rsa_extra$' "$CONFIG" \
  && ok '15 a shared line is commented once, one block negates both providers, and a secondary-host-only entry is found' || { cat "$CONFIG" "$R/shared.log"; fail '15 shared plan'; }
assert_real_config github.com ssh.github.com ssh.dev.azure.com vs-ssh.visualstudio.com gitlab.example.com
if [[ -n $REAL_SSH ]]; then
  for host in github.com ssh.github.com; do
    [[ $(real_g "$host" | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_ed25519_github' ]] || fail "15 real ssh GitHub exclusivity at $host"
  done
  for host in ssh.dev.azure.com vs-ssh.visualstudio.com; do
    [[ $(real_g "$host" | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_rsa_azure_devops' ]] || fail "15 real ssh Azure exclusivity at $host"
  done
  [[ $(real_g gitlab.example.com | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_ed25519' ]] \
    && ok '15 real ssh validates every pinned host and leaves the shared key on other hosts' || fail '15 real ssh other host'
fi
before=$(cksum "$CONFIG")
GH=ok ADO=ok ssh_tty shared-again.log 0 \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/shared-again.log"; fail 'terminal case shared-again.log'; }
[[ "$before" == "$(cksum "$CONFIG")" ]] && ! grep -q 'already uses negated patterns' "$R/shared-again.log" \
  && ok '15 the next run does not reject its own combined negated block or edit it again' || { cat "$CONFIG" "$R/shared-again.log"; fail '15 shared idempotence'; }

# ── a configured ed25519 key cannot stand in for Azure DevOps RSA ──
write_domain "$ADOONLY"
reset_ssh
key id_rsa ssh-rsa
key id_ed25519 ssh-ed25519
printf 'Host *\n  IdentityFile ~/.ssh/id_ed25519\n' > "$CONFIG"
ADO=deny ssh_tty azure-type.log 1 \
  'offer only ~/.ssh/id_rsa to ssh.dev.azure.com and vs-ssh.visualstudio.com, by adding it to ~/.ssh/config? [y/N]|y' \
  "$EDIT_QUESTION|" \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/azure-type.log"; fail 'terminal case azure-type.log'; }
[[ ! -e "$SSHDIR/id_rsa_azure_devops" ]] && ! grep -Eq '^ssh-keygen (-t|-b|-C|-f|-N)' "$CALLS" \
  && grep -q 'Azure DevOps: using ~/.ssh/id_rsa (it already exists)' "$R/azure-type.log" \
  && grep -A1 '^Host ssh.dev.azure.com' "$CONFIG" | grep -q 'id_rsa$' \
  && ok '16 Azure DevOps ignores the configured ed25519 key and reuses the real RSA key instead' || { cat "$CONFIG" "$R/azure-type.log"; fail '16 Azure configured key type'; }

# ── failure text names the user configured key and prints its public half ──
write_domain "$GHONLY"
reset_ssh
key id_ed25519 ssh-ed25519
key id_work ssh-ed25519
printf 'Host github.com\n  IdentityFile ~/.ssh/id_work\n  IdentitiesOnly yes\n' > "$CONFIG"
GH=deny G sync --no-plugins --no-mcp > "$R/configured-state.log" 2>&1 || true
grep -q '~/.ssh/id_work.pub' "$R/configured-state.log" && grep -q 'AAAA-id_work' "$R/configured-state.log" \
  && ! grep -q 'id_ed25519.pub' "$R/configured-state.log" \
  && ok '17 a rejected user-pinned host names id_work and prints id_work.pub, not the generic key' || { cat "$R/configured-state.log"; fail '17 configured provider state'; }

# ── a conditional Include is reported and never edited ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
mkdir -p "$SSHDIR/conf.d"
printf '# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n\nHost github.com\n  Include conf.d/key.conf\n' > "$CONFIG"
printf '  IdentityFile ~/.ssh/id_ed25519\n' > "$SSHDIR/conf.d/key.conf"
before=$(cksum "$SSHDIR/conf.d/key.conf")
GH=ok ssh_tty conditional.log 0 \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/conditional.log"; fail 'terminal case conditional.log'; }
[[ "$before" == "$(cksum "$SSHDIR/conf.d/key.conf")" ]] \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519' "$R/conditional.log" \
  && grep -q 'left alone (it is from an Include inside a Host or Match block)' "$R/conditional.log" \
  && ok '18 an identity inherited from a conditional Include is reported with its exact line and left untouched' || { cat "$R/conditional.log"; fail '18 conditional Include'; }
assert_real_config github.com ssh.github.com

# ── backups cannot be resurrected by a glob Include ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_ed25519_github ssh-ed25519
mkdir -p "$SSHDIR/conf.d"
printf 'Include conf.d/*\n# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n' > "$CONFIG"
printf 'Host *\n  IdentityFile ~/.ssh/id_ed25519\n' > "$SSHDIR/conf.d/key.conf"
chmod 640 "$SSHDIR/conf.d/key.conf"
GH=ok ssh_tty glob.log 0 \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/glob.log"; fail 'terminal case glob.log'; }
! find "$SSHDIR/conf.d" -type f -name '*.gojo-backup' | grep -q . \
  && find "$GOJO_STATE_DIR/ssh-config-backups" -type f -name 'key.conf-*.gojo-backup' | grep -q . \
  && grep -q 'backup: .*ssh-config-backups/' "$R/glob.log" \
  && [[ $(mode_of "$SSHDIR/conf.d/key.conf") == 640 ]] \
  && ok '19 the actual backup path is printed, the backup is outside the Include glob, and the Included file keeps its mode' || { cat "$R/glob.log"; fail '19 glob backup'; }
assert_real_config github.com gitlab.example.com
if [[ -n $REAL_SSH ]]; then
  [[ $(real_g github.com | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_ed25519_github' ]] \
    && [[ $(real_g gitlab.example.com | grep -i '^identityfile ' | sed 's/^identityfile //') == '~/.ssh/id_ed25519' ]] \
    && ok '19 real ssh does not read the backup and resurrect the commented identity' || fail '19 real ssh glob backup'
fi

# ── a key created in this run is registered before exclusions are offered ──
reset_ssh
key id_rsa ssh-rsa
printf 'Host *\n  IdentityFile ~/.ssh/id_rsa\n' > "$CONFIG"
GH=deny ssh_tty created-defer.log 1 \
  'create a new ed25519 SSH key for GitHub at ~/.ssh/id_ed25519_github? [y/N]|y' \
  'offer only ~/.ssh/id_ed25519_github to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/created-defer.log"; fail 'terminal case created-defer.log'; }
grep -q '^  IdentityFile ~/.ssh/id_rsa$' "$CONFIG" && ! grep -q '!github.com' "$CONFIG" \
  && grep -q 'created in this run and is not registered yet; register it, then re-run' "$R/created-defer.log" \
  && ok '20 a newly created unregistered key does not remove the currently working identity; the skip says to register and re-run' || { cat "$CONFIG" "$R/created-defer.log"; fail '20 created key defer'; }
GH=ok ssh_tty created-later.log 0 \
  "$EDIT_QUESTION|y" \
  -- setup --profile base --create-ssh-key --no-plugins --no-mcp \
  || { cat "$R/created-later.log"; fail 'terminal case created-later.log'; }
grep -q '^Host \* !github.com !ssh.github.com$' "$CONFIG" \
  && ok '20 after registration the untouched original entry can still be made exclusive' || { cat "$CONFIG" "$R/created-later.log"; fail '20 created key later'; }
assert_real_config github.com ssh.github.com

# ── skipped lines and reasons are printed without a terminal; nothing changes ──
reset_ssh
key id_ed25519 ssh-ed25519
key id_rsa ssh-rsa
key id_ed25519_github ssh-ed25519
printf '# >>> gojo ssh github >>>\nHost github.com ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519_github\n  IdentitiesOnly yes\nHost *\n# <<< gojo ssh github <<<\n\nHost * !ssh.github.com\n  IdentityFile ~/.ssh/id_rsa\nMatch host github.com\n  IdentityFile ~/.ssh/id_ed25519\n' > "$CONFIG"
before=$(cksum "$CONFIG")
GH=ok G setup --profile base --create-ssh-key --no-plugins --no-mcp > "$R/skips-nontty.log" 2>&1 < /dev/null \
  || { cat "$R/skips-nontty.log"; fail '21 non-tty setup'; }
[[ "$before" == "$(cksum "$CONFIG")" ]] \
  && grep -q 'IdentityFile ~/.ssh/id_rsa' "$R/skips-nontty.log" \
  && grep -q 'left alone (its Host line already uses negated patterns)' "$R/skips-nontty.log" \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519' "$R/skips-nontty.log" \
  && grep -q 'left alone (it is inside a Match block)' "$R/skips-nontty.log" \
  && [[ ! -d "$GOJO_STATE_DIR/ssh-config-backups" ]] \
  && ok '21 Match and negated-Host entries show their exact lines and reasons without a TTY, with no edit or backup' || { cat "$R/skips-nontty.log"; fail '21 non-tty skipped entries'; }
assert_real_config github.com ssh.github.com
else
  echo 'skip - the SSH prompts need expect(1)'
fi
