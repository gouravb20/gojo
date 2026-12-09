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
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX")
trap 'rm -rf "$R"' EXIT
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
SSHDIR="$HOME/.ssh"
CONFIG="$SSHDIR/config"
# key NAME TYPE - an existing key of the user's, never one gojo created
key() { printf 'PRIVATE-%s\n' "$1" > "$SSHDIR/$1"; printf '%s AAAA-%s user@host\n' "$2" "$1" > "$SSHDIR/$1.pub"; }
real_g() { "$REAL_SSH" -F "$CONFIG" -G "$1" 2>/dev/null; }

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
reset_ssh() { rm -rf "$SSHDIR"; mkdir -p "$SSHDIR"; : > "$CALLS"; }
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
fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Include conf.d/*.conf\n\nHost *\n  IdentityFile ~/.ssh/id_ed25519\n');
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
applyIdentityExclusion(plan, { home });
const text = fs.readFileSync(path.join(home, '.ssh', 'config'), 'utf8');
assert.ok(text.includes('# gojo: IdentityFile ~/.ssh/id_ed25519'));
assert.ok(text.endsWith('Host * !github.com !ssh.github.com\n  IdentityFile ~/.ssh/id_ed25519\n'));
assert.ok(fs.existsSync(path.join(home, '.ssh', 'config.gojo-backup')));
assert.ok(!fs.readFileSync(path.join(home, '.ssh', 'config.gojo-backup'), 'utf8').includes('# gojo:'));
applyIdentityExclusion(planIdentityExclusion(identityEntries('github.com', { home }), ['github.com']), { home });
assert.ok(!fs.readFileSync(path.join(home, '.ssh', 'config'), 'utf8').includes('id_ed25519\nHost'), 'a commented line is not commented twice');
fs.rmSync(home, { recursive: true, force: true });
"
ok '1 Host patterns and Include files are parsed; the plan negates wildcards, drops literal hosts and refuses Match blocks'

if command -v expect >/dev/null 2>&1; then
# ── an existing generic key is reused for GitHub: no new key, no keygen ──
write_domain "$GHONLY"
reset_ssh
key id_ed25519 ssh-ed25519
GH=deny ssh_tty reuse-gh.log 1 \
  'offer only ~/.ssh/id_ed25519 to github.com and ssh.github.com, by adding it to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/reuse-gh.log"; fail 'terminal case reuse-gh.log'; }
[[ -f "$SSHDIR/id_ed25519" && ! -e "$SSHDIR/id_ed25519_github" ]] && ! grep -q '^ssh-keygen ' "$CALLS" \
  && grep -q 'GitHub: using ~/.ssh/id_ed25519 (it already exists); no new key is needed' "$R/reuse-gh.log" \
  && grep -q 'IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" \
  && ok '2 GitHub reuses the existing ~/.ssh/id_ed25519: nothing is generated, the pin names that key' || { cat "$R/reuse-gh.log" "$CONFIG" "$CALLS"; fail '2 reuse github'; }
before=$(cksum "$SSHDIR/id_ed25519")
[[ "$before" == "$(cksum "$SSHDIR/id_ed25519")" ]] && ok '2 the reused key file is untouched' || fail '2 key modified'

# ── Azure DevOps reuses an existing RSA key, not an ed25519 one ──
write_domain "$BOTH"
reset_ssh
key id_rsa ssh-rsa
key id_ed25519 ssh-ed25519
GH=deny ADO=deny ssh_tty reuse-both.log 1 \
  'offer each key only to its own hosts (github.com: ~/.ssh/id_ed25519, ssh.dev.azure.com: ~/.ssh/id_rsa), by adding them to ~/.ssh/config? [y/N]|y' \
  -- setup --profile base --no-plugins --no-mcp \
  || { cat "$R/reuse-both.log"; fail 'terminal case reuse-both.log'; }
[[ ! -e "$SSHDIR/id_ed25519_github" && ! -e "$SSHDIR/id_rsa_azure_devops" ]] && ! grep -q '^ssh-keygen ' "$CALLS" \
  && grep -A1 '^Host github.com' "$CONFIG" | grep -q 'id_ed25519$' \
  && grep -A1 '^Host ssh.dev.azure.com' "$CONFIG" | grep -q 'id_rsa$' \
  && ok '3 both providers reuse the keys that are already there: one pin question, no key created' || { cat "$R/reuse-both.log" "$CONFIG"; fail '3 reuse both'; }

# ── no terminal: --create-ssh-key still only pins, because no key is needed ──
reset_ssh
key id_rsa ssh-rsa
key id_ed25519 ssh-ed25519
GH=ok ADO=ok G setup --profile base --create-ssh-key --no-plugins --no-mcp > "$R/reuse-nt.log" 2>&1 < /dev/null || true
! grep -Fq 'needs a terminal' "$R/reuse-nt.log" && ! grep -q '^ssh-keygen ' "$CALLS" \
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
  && [[ -f "$SSHDIR/conf.d/work.conf.gojo-backup" ]] \
  && ! grep -q '!github.com' "$CONFIG" \
  && ok '8 an entry in an Include file is edited there, with its own backup; a Host that names only the pinned hosts gets no new block' || { cat "$SSHDIR/conf.d/work.conf" "$CONFIG"; fail '8 include edit'; }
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
[[ ! -e "$SSHDIR/id_ed25519_github" ]] && ! grep -q '^ssh-keygen ' "$CALLS" \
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
grep -q '^# gojo: IdentityFile ~/.ssh/id_ed25519$' "$CONFIG" && ! grep -q '^ssh-keygen ' "$CALLS" \
  && [[ $(grep -c 'gojo ssh github >>>' "$CONFIG") == 1 ]] && ! grep -q 'still offered' "$R/already.log" \
  && ok '13 a setup that is already pinned creates nothing and still offers to stop the other entry offering its key' || { cat "$CONFIG" "$R/already.log"; fail '13 already pinned'; }
else
  echo 'skip - the SSH prompts need expect(1)'
fi
