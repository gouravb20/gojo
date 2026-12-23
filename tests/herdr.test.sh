#!/bin/bash
# Isolated tests for the optional Herdr TUI integration (gojo herdr sync|open, worktree create --herdr).
# Herdr is never run: a stateful fake `herdr` executable on PATH records every call and emulates the
# native CLI (api snapshot, workspace/tab create/rename/focus) against a JSON file.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-test.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-test.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; } # canonical: macOS TMPDIR lives behind the /var -> /private/var symlink; a dedicated test below covers symlinked workspaces
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/bin" "$R/nobin" "$R/foreign"
WS=$R/ws; mkdir -p "$WS/.gojo" "$WS/repos/group"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); export SOURCE
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
NODE=$(command -v node); GIT=$(command -v git)
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$WS"
unset GOJO_PROFILE GOJO_CONFIG_HOME
export HERDR_STATE=$R/herdr-state.json HERDR_CALLS=$R/herdr-calls.jsonl ALL_CALLS=$R/herdr-all-calls.jsonl BREW_CALLS=$R/brew-calls
unset HERDR_ENV HERDR_SESSION HERDR_SOCKET_PATH # never inherit a real Herdr from the host
export HERDR_SESSION=test-session HERDR_SOCKET_PATH=$R/herdr-test.sock GIT_CALLS=$R/git-calls
: > "$HERDR_CALLS"; : > "$ALL_CALLS"; : > "$BREW_CALLS"; : > "$HERDR_SOCKET_PATH" # a stand-in file: Gojo only resolves the path, the fake herdr never listens
export PATH="$R/bin:$PATH"
printf '#!/bin/sh\necho "git $*" >> "%s"\nexec "%s" "$@"\n' "$GIT_CALLS" "$GIT" > "$R/bin/git"; chmod +x "$R/bin/git" # logs every Git call Gojo makes
: > "$GIT_CALLS"

pass=0; failures=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { failures=$((failures+1)); echo "not ok - $1" >&2; }
# t NAME CMD... : pass when CMD succeeds; on failure show its stderr.
t() { local name=$1; shift; if "$@" >/dev/null 2>"$R/t.err"; then ok "$name"; else fail "$name"; sed 's/^/    /' "$R/t.err" >&2; fi; }
# n NAME CMD... : pass when CMD fails (negated t).
n() { local name=$1; shift; if "$@" >/dev/null 2>&1; then fail "$name"; else ok "$name"; fi; }
G() { node "$B/gojo.mjs" "$@"; }
# H ARGS... : run gojo, keep combined output in $R/last.log and status in $RC.
H() { G "$@" >"$R/last.log" 2>&1; RC=$?; }
# Hc DIR ARGS... : like H but with DIR as the working directory.
Hc() { local d=$1; shift; ( cd "$d" && G "$@" ) >"$R/last.log" 2>&1; RC=$?; }
rc() { [[ "$RC" == "$1" ]]; }
rc_nonzero() { [[ "$RC" != 0 ]]; }
said() { grep -Fq -- "$1" "$R/last.log"; }
commit() { git -C "$1" add .; git -C "$1" -c user.name=Test -c user.email=test@example.invalid commit -qm "$2"; }

# ---------------------------------------------------------------- query helpers (node, no deps)
cat > "$R/q.js" <<'JS'
const fs = require('fs');
const [mode, file, expr] = process.argv.slice(2);
const rp = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const read = () => fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const isMut = (a) => (a[0] === 'workspace' && ['create', 'focus', 'rename', 'close'].includes(a[1]))
  || (a[0] === 'tab' && ['create', 'rename', 'focus', 'close'].includes(a[1]));
let ctx;
if (mode === 'state' || mode === 'print') {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  const wsByLabel = (l) => s.workspaces.filter((w) => w.label === l);
  const tabsOf = (wid) => s.tabs.filter((t) => t.workspace_id === wid);
  const panesOfTab = (tid) => s.panes.filter((p) => p.tab_id === tid);
  const tabsByCwd = (cwd) => s.tabs.filter((t) => panesOfTab(t.tab_id).some((p) => rp(p.cwd) === rp(cwd)));
  const mine = (w) => w.workspace_id !== 'w1' && w.workspace_id !== 'wD';
  const mineWs = () => s.workspaces.filter(mine);
  const foreignNow = () => JSON.stringify({
    w: s.workspaces.filter((w) => !mine(w)).map(({ focused, ...r }) => r),
    t: s.tabs.filter((t) => !mine({ workspace_id: t.workspace_id })).map(({ focused, ...r }) => r),
    p: s.panes.filter((p) => !mine({ workspace_id: p.workspace_id })).map(({ focused, ...r }) => r),
  });
  ctx = { s, rp, wsByLabel, tabsOf, panesOfTab, tabsByCwd, mineWs, foreignNow };
} else {
  const c = read();
  const mut = c.filter((x) => isMut(x.argv));
  ctx = { c, mut, rp, isMut };
}
const v = new Function(...Object.keys(ctx), `return (${expr});`)(...Object.values(ctx));
if (mode === 'print') { console.log(v); process.exit(0); }
if (!v) { console.error(`assertion false: ${expr}`); process.exit(1); }
JS
S() { node "$R/q.js" state "$HERDR_STATE" "$1"; }
C() { node "$R/q.js" calls "$HERDR_CALLS" "$1"; }

# ---------------------------------------------------------------- fake herdr
cat > "$R/bin/herdr" <<JS
#!$NODE
// Fake herdr 0.9.5: stateful, records every invocation, never touches a real session.
const fs = require('fs');
const argv = process.argv.slice(2);
const E = process.env;
fs.appendFileSync(E.HERDR_CALLS, JSON.stringify({ argv, cwd: process.cwd(), session: E.HERDR_SESSION || null, socket: E.HERDR_SOCKET_PATH || null }) + '\n');
const out = (result) => { process.stdout.write(JSON.stringify({ id: '1', result }) + '\n'); };
const err = (code, message, status = 1) => { process.stderr.write(JSON.stringify({ id: '1', error: { code, message } }) + '\n'); process.exit(status); };
const sleep = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
if (argv[0] === '--version') { console.log('herdr 0.9.5'); process.exit(0); }
if (E.HERDR_FAKE_NO_SERVER) err('no_server', 'no running herdr session');
// state lock (mkdir is atomic) so concurrent gojo processes see a consistent server
const lock = E.HERDR_STATE + '.lock';
for (let i = 0; ; i++) { try { fs.mkdirSync(lock); break; } catch { if (i > 2000) err('lock', 'stuck'); sleep(5); } }
process.on('exit', () => { try { fs.rmdirSync(lock); } catch {} });
const done = (fn) => fn();
const flag = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
const s = JSON.parse(fs.readFileSync(E.HERDR_STATE, 'utf8'));
const save = () => fs.writeFileSync(E.HERDR_STATE, JSON.stringify(s, null, 2));
const snap = () => ({
  version: '0.9.5', protocol: 22, focused_workspace_id: s.focus.w, focused_tab_id: s.focus.t, focused_pane_id: s.focus.p,
  workspaces: s.workspaces.map((w, i) => ({ workspace_id: w.workspace_id, label: w.label, tokens: [], tab_count: s.tabs.filter((t) => t.workspace_id === w.workspace_id).length,
    active_tab_id: w.active_tab, focused: s.focus.w === w.workspace_id, pane_count: s.panes.filter((p) => p.workspace_id === w.workspace_id).length, agent_status: 'idle', number: i + 1 })),
  tabs: s.tabs.map((t, i) => ({ ...t, number: i + 1, focused: s.focus.t === t.tab_id, pane_count: s.panes.filter((p) => p.tab_id === t.tab_id).length, agent_status: 'idle' })),
  panes: s.panes.map((p) => ({ foreground_cwd: p.cwd, label: null, focused: s.focus.p === p.pane_id, terminal_id: 'x' + p.pane_id, agent_status: 'idle', revision: 1, ...p })),
  layouts: [], agents: [],
});
const mutating = () => {
  s.mut = (s.mut || 0) + 1;
  const failAt = Number(E.HERDR_FAKE_FAIL_AT || 0);
  const fails = failAt && s.mut === failAt;
  return { fails, applied: E.HERDR_FAKE_FAIL_APPLIED === '1' };
};
const makeTab = (w, label, cwd, focus) => {
  w.nextT = (w.nextT || 0) + 1; w.nextP = (w.nextP || 0) + 1;
  const tab = { tab_id: w.workspace_id + ':t' + w.nextT, workspace_id: w.workspace_id, label };
  const pane = { pane_id: w.workspace_id + ':p' + w.nextP, tab_id: tab.tab_id, workspace_id: w.workspace_id, cwd };
  s.tabs.push(tab); s.panes.push(pane); s.created.push(tab.tab_id);
  if (!w.active_tab || focus) w.active_tab = tab.tab_id;
  if (focus) { s.focus = { w: w.workspace_id, t: tab.tab_id, p: pane.pane_id }; }
  return { tab, pane };
};
done(() => {
  const cmd = argv.slice(0, 2).join(' ');
  if (cmd === 'api snapshot') {
    sleep(Number(E.HERDR_FAKE_SNAPSHOT_DELAY_MS || 0));
    if (E.HERDR_FAKE_FAIL_SNAPSHOT) err('snapshot_failed', 'injected snapshot failure');
    out(E.HERDR_FAKE_ENVELOPE === 'wrapped' ? { type: 'session_snapshot', snapshot: snap() } : snap());
    return;
  }
  if (!['workspace create', 'tab create', 'tab rename', 'workspace focus', 'tab focus'].includes(cmd)) err('unknown_command', 'fake herdr does not support: ' + argv.join(' '), 2);
  const m = mutating();
  if (m.fails && !m.applied) { save(); err('injected', 'injected failure on mutating call ' + s.mut); }
  const focus = !argv.includes('--no-focus'); // real herdr default is to focus
  if (cmd === 'workspace create') {
    const cwd = flag('--cwd'), label = flag('--label');
    if (!cwd || !label || !cwd.startsWith('/')) err('bad_request', 'workspace create needs absolute --cwd and --label', 2);
    s.nextW += 1;
    const w = { workspace_id: 'w' + s.nextW, label, active_tab: null };
    s.workspaces.push(w); s.created.push(w.workspace_id);
    const { tab, pane } = makeTab(w, 'shell', cwd, focus);
    if (focus) s.focus = { w: w.workspace_id, t: tab.tab_id, p: pane.pane_id };
    save();
    if (E.HERDR_FAKE_CHMOD_AFTER_CREATE) fs.chmodSync(E.HERDR_FAKE_CHMOD_AFTER_CREATE, 0o500); // make Gojo's mapping commit fail
    if (m.fails) err('injected', 'applied then failed');
    out({ type: 'workspace_created', workspace: { workspace_id: w.workspace_id, label }, tab, root_pane: pane });
  } else if (cmd === 'tab create') {
    const w = s.workspaces.find((x) => x.workspace_id === flag('--workspace'));
    const cwd = flag('--cwd'), label = flag('--label');
    if (!w) err('workspace_not_found', 'no such workspace ' + flag('--workspace'));
    if (!cwd || !label || !cwd.startsWith('/')) err('bad_request', 'tab create needs absolute --cwd and --label', 2);
    const { tab, pane } = makeTab(w, label, cwd, focus);
    save();
    if (E.HERDR_FAKE_CHMOD_AFTER_CREATE) fs.chmodSync(E.HERDR_FAKE_CHMOD_AFTER_CREATE, 0o500);
    if (m.fails) err('injected', 'applied then failed');
    out({ type: 'tab_created', tab, root_pane: pane });
  } else if (cmd === 'tab rename') {
    const t = s.tabs.find((x) => x.tab_id === argv[2]);
    if (!t) err('tab_not_found', 'no such tab ' + argv[2]);
    t.label = argv[3]; save();
    if (m.fails) err('injected', 'applied then failed');
    out({ type: 'tab_info', tab: t });
  } else if (cmd === 'workspace focus') {
    const w = s.workspaces.find((x) => x.workspace_id === argv[2]);
    if (!w) err('workspace_not_found', 'no such workspace ' + argv[2]);
    const t = s.tabs.find((x) => x.tab_id === w.active_tab);
    s.focus = { w: w.workspace_id, t: t && t.tab_id, p: (s.panes.find((p) => p.tab_id === (t && t.tab_id)) || {}).pane_id }; save();
    out({ type: 'workspace_info', workspace: { workspace_id: w.workspace_id } });
  } else if (cmd === 'tab focus') {
    const t = s.tabs.find((x) => x.tab_id === argv[2]);
    if (!t) err('tab_not_found', 'no such tab ' + argv[2]);
    const w = s.workspaces.find((x) => x.workspace_id === t.workspace_id); w.active_tab = t.tab_id;
    s.focus = { w: w.workspace_id, t: t.tab_id, p: (s.panes.find((p) => p.tab_id === t.tab_id) || {}).pane_id }; save();
    out({ type: 'tab_info', tab: t });
  }
});
JS
chmod +x "$R/bin/herdr"
# brew must never be needed by sync/open; record if anything calls it.
printf '#!/bin/sh\necho "brew $*" >> "%s"\nexit 1\n' "$BREW_CALLS" > "$R/bin/brew"; chmod +x "$R/bin/brew"

# Seed a herdr session: w1 is a foreign workspace (must never be touched); optional decoy wD.
fresh() {
  cat "$HERDR_CALLS" >> "$ALL_CALLS" 2>/dev/null; : > "$HERDR_CALLS"
  rm -rf "$R/state/herdr" # Gojo's id mapping describes one Herdr session; a new fake session starts unmapped
  node - "$HERDR_STATE" "$R/foreign" "${1:-}" "$R/elsewhere" "$WS/repos/group/code" <<'JS'
const fs = require('fs');
const [file, foreign, decoy, elsewhere, mainClone] = process.argv.slice(2);
const s = { nextW: 1 + (decoy ? 0 : 0), mut: 0, created: [], focus: { w: 'w1', t: 'w1:t1', p: 'w1:p1' },
  workspaces: [{ workspace_id: 'w1', label: 'foreign', active_tab: 'w1:t1', nextT: 2, nextP: 2 }],
  tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: 'main' }, { tab_id: 'w1:t2', workspace_id: 'w1', label: 'agent-claude-123-demo' }],
  panes: [{ pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', cwd: foreign }, { pane_id: 'w1:p2', tab_id: 'w1:t2', workspace_id: 'w1', cwd: foreign + '/decoy' }] };
if (decoy) {
  s.workspaces.push({ workspace_id: 'wD', label: 'group/code', active_tab: 'wD:t1', nextT: 1, nextP: 1 });
  s.tabs.push({ tab_id: 'wD:t1', workspace_id: 'wD', label: 'agent-claude-123-demo' });
  s.panes.push({ pane_id: 'wD:p1', tab_id: 'wD:t1', workspace_id: 'wD', cwd: decoy === 'decoy-same' ? mainClone : elsewhere });
}
s.nextW = 1; // new gojo-created ids start at w2 (wD is a fixed id)
fs.writeFileSync(file, JSON.stringify(s, null, 2));
JS
  FOREIGN_SEED=$(node "$R/q.js" print "$HERDR_STATE" 'foreignNow()')
}
foreign_untouched() { S "foreignNow() === ${FOREIGN_SEED@Q}" ; }
no_foreign_target() { C "!mut.some(x => x.argv.some(a => a === 'w1' || a.startsWith('w1:') || a === 'wD' || a.startsWith('wD:')))"; }
no_herdr_calls() { [[ ! -s "$HERDR_CALLS" ]]; }
calls_only_version() { C "c.length === 1 && c[0].argv.join(' ') === '--version'"; }
no_mutation() { C "mut.length === 0"; }

# ---------------------------------------------------------------- Git + workspace fixture
SEED=$R/seed; mkdir "$SEED"; git -C "$SEED" init -qb main
printf 'one\n' > "$SEED/file.txt"; commit "$SEED" initial
git -C "$SEED" checkout -qb develop; echo develop > "$SEED/develop.txt"; commit "$SEED" develop
REMOTE=$R/remote.git; git clone -q --bare "$SEED" "$REMOTE"
for repo in code other undeclared; do git clone -q "$REMOTE" "$WS/repos/group/$repo"; done
mkdir -p "$WS/repos/group/plain"; echo not-git > "$WS/repos/group/plain/README"
git -C "$WS/repos/group/code" worktree add -q -b linked-branch "$WS/repos/group/linked" develop # declared but a linked worktree, not a main clone
python3 -I - "$WS" <<'PY'
import json,sys,os
ws=sys.argv[1]
d=json.load(open(os.environ['SOURCE']+'/domain.example.json')); d['profile']='base'; d['mcp']={'enabled':False,'servers':[]}
d['repositories']={'root':'repos','wiki':[],'submodules':False,'items':[
  {'path':'repos/group/code'},'repos/group/other',{'path':'repos/group/absent'},{'path':'repos/group/plain'},{'path':'repos/group/linked'}]}
json.dump(d,open(ws+'/domain.json','w'),indent=2)
json.dump({'version':1,'repository_groups':['group'],'master_first_patterns':[],'development_branch_priority':['develop','master'],
  'master_branch_priority':['master','develop'],'base_branch_overrides':{},'task_directory':'dash','context_root':'.gojo/context/active'},
  open(ws+'/.gojo/worktree-policy.json','w'),indent=2)
PY
CODE=$WS/repos/group/code; OTHER=$WS/repos/group/other
T1=agent/claude/123-demo; T1DIR=agent-claude-123-demo
dest() { G worktree path "$1" "$2" "$3"; }
mk_task() { G worktree create "$1" "$2" "$3" >"$R/mk.log" 2>&1 || { cat "$R/mk.log" >&2; return 1; }; }
markers() { find "$1/.git/gojo-worktrees" -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }
marker_file() { node -e 'const c=require("crypto"),p=require("path");console.log(p.join(process.argv[1],"gojo-worktrees",c.createHash("sha256").update(p.resolve(process.argv[2])).digest("hex").slice(0,24)+".json"))' "$1" "$2"; }

# ================================================================ 0. compat and no-herdr paths
fresh
H herdr
if rc 0 && said 'herdr: already installed' && calls_only_version; then ok 'bare gojo herdr keeps its install semantics (only --version)'; else fail 'bare gojo herdr keeps its install semantics'; cat "$R/last.log" >&2; fi
: > "$HERDR_CALLS"
t 'worktree create without --herdr succeeds' mk_task group code "$T1"
t 'unrelated create never calls Herdr' no_herdr_calls
DEST1=$(dest group code "$T1"); DEST1R=$(cd "$DEST1" && pwd -P)
t 'plain create still produces exactly one worktree and one marker' bash -c "[[ -e '$DEST1/.git' && \$(find '$CODE/.git/gojo-worktrees' -name '*.json' | wc -l | tr -d ' ') == 1 ]]"
# Herdr absent from PATH entirely: create without --herdr must not care.
ln -sf "$NODE" "$R/nobin/node"; ln -sf "$R/bin/git" "$R/nobin/git"; for x in sh uname env; do ln -sf "$(command -v $x)" "$R/nobin/$x"; done
ln -sf "$R/bin/brew" "$R/nobin/brew"
GN() { PATH="$R/nobin" "$NODE" "$B/gojo.mjs" "$@" >"$R/last.log" 2>&1; RC=$?; }
GN worktree create group code agent/claude/150-nohost
t 'create without --herdr works when Herdr is not installed' rc 0

# ================================================================ 1. herdr missing, session missing
for sub in "herdr sync" "herdr open group code" "herdr open group code $T1"; do
  : > "$BREW_CALLS"
  GN $sub
  if rc_nonzero && said 'herdr' && [[ ! -s "$BREW_CALLS" ]]; then ok "missing Herdr: '$sub' fails actionably without installing"; else fail "missing Herdr: '$sub' fails actionably without installing"; cat "$R/last.log" >&2; fi
done
: > "$BREW_CALLS"; fresh
GN worktree create group code agent/claude/151-missing --herdr
if rc_nonzero && [[ ! -s "$BREW_CALLS" ]] && no_herdr_calls; then ok 'missing Herdr: create --herdr fails and never installs or starts anything'; else fail 'missing Herdr: create --herdr'; cat "$R/last.log" >&2; fi
t 'missing Herdr: create --herdr does not leave a half-made worktree behind' bash -c "! git -C '$CODE' branch --list agent/claude/151-missing | grep -q ."
# A socket path that does not resolve is refused before any native call.
fresh; HERDR_SOCKET_PATH="$R/missing.sock" H herdr sync
if rc_nonzero && said 'HERDR_SOCKET_PATH' && no_herdr_calls; then ok 'unresolvable HERDR_SOCKET_PATH: sync refuses before any native call'; else fail 'unresolvable HERDR_SOCKET_PATH: sync refuses'; cat "$R/last.log" >&2; fi
fresh; HERDR_SOCKET_PATH="$R/missing.sock" H herdr open group code "$T1"
if rc_nonzero && no_herdr_calls; then ok 'unresolvable HERDR_SOCKET_PATH: open refuses before any native call'; else fail 'unresolvable HERDR_SOCKET_PATH: open refuses'; fi

# Session matrix: no HERDR_* uses Herdr's default session; any explicit value is honoured; stale explicit values never fall back.
for spec in "none:" "env:HERDR_ENV=1" "session:HERDR_SESSION=x" "socket:HERDR_SOCKET_PATH=$HERDR_SOCKET_PATH"; do
  name=${spec%%:*}; kv=${spec#*:}
  fresh
  env -u HERDR_ENV -u HERDR_SESSION -u HERDR_SOCKET_PATH ${kv:+"$kv"} "$NODE" "$B/gojo.mjs" herdr sync >"$R/last.log" 2>&1; RC=$?
  if rc 0 && S "mineWs().length === 2"; then ok "session matrix ($name): sync proceeds"; else fail "session matrix ($name): sync proceeds"; cat "$R/last.log" >&2; fi
done
fresh; env -u HERDR_ENV -u HERDR_SESSION -u HERDR_SOCKET_PATH "$NODE" "$B/gojo.mjs" herdr open group code "$T1" --no-focus >"$R/last.log" 2>&1; RC=$?
t 'no HERDR_* variables: open uses the default session' rc 0
t 'no HERDR_* variables: nothing is forwarded to the fake as a session' C "c.length > 0 && c.every(x => x.session === null && x.socket === null)"
fresh; HERDR_SESSION=x HERDR_SOCKET_PATH="$R/missing.sock" H herdr sync
if rc_nonzero && said 'HERDR_SOCKET_PATH' && no_herdr_calls; then ok 'a missing socket fails even when HERDR_SESSION is also set (no fallback)'; else fail 'a missing socket with HERDR_SESSION set must fail'; cat "$R/last.log" >&2; fi
# The same session name on different sockets is a different Herdr.
: > "$R/sockA"; : > "$R/sockB"
fresh; HERDR_SESSION=x HERDR_SOCKET_PATH="$R/sockA" H herdr sync; : > "$HERDR_CALLS"
HERDR_SESSION=x HERDR_SOCKET_PATH="$R/sockB" H herdr sync
t 'same session name on a different socket has its own mapping' C "mut.length === 2"
: > "$HERDR_CALLS"; HERDR_SESSION=x HERDR_SOCKET_PATH="$R/sockA" H herdr sync
t 'the original session+socket pair is still recognized' no_mutation
fresh; HERDR_SESSION= HERDR_SOCKET_PATH="$R/sockA" H herdr sync; : > "$HERDR_CALLS"; HERDR_SESSION= HERDR_SOCKET_PATH="$R/sockB" H herdr sync
t 'two different sockets (no session name) are separate mappings' C "mut.length === 2"

# ================================================================ 2. sync
fresh
H herdr sync
t 'sync succeeds' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2
t 'sync creates one repo space per declared existing main clone (code, other)' S "mineWs().map(w => w.label).sort().join() === 'group/code,group/other'"
t 'sync space cwd is the main clone' S "mineWs().every(w => s.panes.filter(p => p.workspace_id === w.workspace_id).every(p => rp(p.cwd) === rp('$WS/repos/group/' + w.label.split('/')[1])))"
t 'sync skips missing, plain, linked-worktree and undeclared repos' S "!s.workspaces.some(w => /absent|plain|linked|undeclared/.test(w.label)) && !s.panes.some(p => /\\/(absent|plain|linked|undeclared)\$/.test(p.cwd))"
t 'sync only reads then creates workspaces (no tab/rename/focus calls)' C "mut.length > 0 && mut.every(x => x.argv[0] === 'workspace' && x.argv[1] === 'create')"
t 'sync does not steal focus' S "s.focus.w === 'w1' && s.focus.t === 'w1:t1'"
t 'sync forwards HERDR_SESSION and HERDR_SOCKET_PATH untouched' C "c.length > 0 && c.every(x => x.session === 'test-session' && x.socket === '$HERDR_SOCKET_PATH')"
t 'sync never touches foreign Herdr objects' foreign_untouched
t 'sync never targets foreign ids' no_foreign_target
: > "$HERDR_CALLS"; H herdr sync
t 'sync rerun is idempotent (zero mutating calls)' no_mutation
t 'sync rerun leaves exactly two spaces' S "mineWs().length === 2"
for env in wrapped plain; do
  : > "$HERDR_CALLS"; HERDR_FAKE_ENVELOPE=$env H herdr sync
  t "sync accepts the $env snapshot envelope" rc 0
  t "sync $env envelope: no mutation" no_mutation
done
H herdr sync --focus
t 'sync --focus is refused (sync never focuses)' rc_nonzero
# Ids that no longer exist in the live session are never trusted nor silently replaced.
node - "$HERDR_STATE" <<'JS'
const fs = require('fs'); let t = fs.readFileSync(process.argv[2], 'utf8');
t = t.replace(/"w(\d+)(?=["':])/g, (m, n) => (n === '1' ? m : `"w${Number(n) + 40}`));
fs.writeFileSync(process.argv[2], t);
JS
: > "$HERDR_CALLS"; H herdr sync
t 'sync with remembered ids gone from Herdr reports attention instead of guessing' rc_nonzero
t 'sync with stale ids makes no mutation and no duplicates' no_mutation
t 'sync with stale ids leaves exactly two spaces' S "mineWs().length === 2"
H herdr sync --recreate
t 'sync --recreate replaces Gojo record of vanished objects' rc 0
t 'sync --recreate creates exactly the missing spaces' S "mineWs().length === 4"
# partial failure: second workspace create fails, rerun converges
fresh; HERDR_FAKE_FAIL_AT=2 H herdr sync
t 'sync reports failure when a native call fails' rc_nonzero
t 'sync partial failure leaves exactly one space' S "mineWs().length === 1"
: > "$HERDR_CALLS"; H herdr sync
t 'sync rerun after an uncertain native create reports needs-attention (exit 1)' rc_nonzero
t 'sync rerun after an uncertain native create mutates nothing' no_mutation
H herdr sync --recreate
t 'sync --recreate retries only the uncertain space' rc 0
t 'sync --recreate converges to two spaces, no duplicate' S "mineWs().map(w => w.label).sort().join() === 'group/code,group/other'"
: > "$HERDR_CALLS"; H herdr sync
t 'sync is idempotent once the uncertain create is resolved' no_mutation
# no server
fresh; HERDR_FAKE_NO_SERVER=1 H herdr sync
if rc_nonzero && said 'no running herdr session' && no_mutation; then ok 'sync without a running Herdr session fails clearly with no mutation'; else fail 'sync without a running Herdr session'; cat "$R/last.log" >&2; fi
# Pre-existing objects are never adopted by label or cwd, and are never mutated.
for kind in decoy decoy-same; do
  fresh $kind; H herdr sync
  t "sync ($kind): a same-labelled pre-existing workspace is left untouched" foreign_untouched
  t "sync ($kind): never targets pre-existing ids" no_foreign_target
  t "sync ($kind): creates Gojo's own spaces beside it" S "mineWs().map(w => w.label).sort().join() === 'group/code,group/other'"
done
# Spaces are per Herdr session.
fresh; H herdr sync; : > "$HERDR_CALLS"; HERDR_SESSION=other-session H herdr sync
t 'a different Herdr session has its own mapping' C "mut.length === 2"

# ================================================================ 3. open: success, idempotence, labels, focus
fresh
H herdr open group code "$T1"
t 'open succeeds for an owned task worktree' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2
t 'open creates exactly one group/code space' S "wsByLabel('group/code').length === 1"
t 'open task tab: cwd is the worktree, labelled with the task directory' S "(() => { const tabs = tabsByCwd('$DEST1R'); return tabs.length === 1 && tabs[0].label === '$T1DIR'; })()"
t 'open task tab lives in the group/code space' S "(() => { const tab = tabsByCwd('$DEST1R')[0]; return tab.workspace_id === wsByLabel('group/code')[0].workspace_id; })()"
t 'open space cwd is the main clone' S "wsByLabel('group/code').length === 1 && s.panes.some(p => p.workspace_id === wsByLabel('group/code')[0].workspace_id && rp(p.cwd) === rp('$CODE'))"
t 'open creates no group/other or other repo space' S "mineWs().map(w => w.label).join() === 'group/code'"
t 'open focuses the task tab by default' S "(() => { const tab = tabsByCwd('$DEST1R')[0]; return s.focus.t === tab.tab_id && s.focus.w === tab.workspace_id; })()"
t 'open never touches foreign Herdr objects (decoy tab with the same label in w1 is ignored)' foreign_untouched
t 'open never targets foreign ids' no_foreign_target
: > "$HERDR_CALLS"; H herdr open group code "$T1"
t 'open rerun is idempotent (zero mutating calls other than focus)' C "mut.every(x => x.argv[1] === 'focus')"
t 'open rerun keeps exactly one task tab' S "tabsByCwd('$DEST1R').length === 1"
# --no-focus leaves the user's focus alone
fresh; H herdr open group code "$T1" --no-focus
t 'open --no-focus succeeds' rc 0
t 'open --no-focus leaves focus untouched' S "s.focus.w === 'w1' && s.focus.t === 'w1:t1'"
t 'open --no-focus issues no focus calls' C "!mut.some(x => x.argv[1] === 'focus' || x.argv.includes('--focus'))"
t 'open --no-focus still creates the task tab' S "tabsByCwd('$DEST1R').length === 1"
: > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
t 'open --no-focus rerun mutates nothing at all' no_mutation
# Auto-title plugins rewrite labels: reuse by mapped id + cwd, never duplicate.
node - "$HERDR_STATE" "$T1DIR" <<'JS'
const fs = require('fs'); const f = process.argv[2]; const s = JSON.parse(fs.readFileSync(f, 'utf8'));
const t = s.tabs.find((x) => x.label === process.argv[3] && x.workspace_id !== 'w1'); t.label = '1 · demo';
fs.writeFileSync(f, JSON.stringify(s, null, 2));
JS
: > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
t 'open reuses a task tab whose label was rewritten' rc 0
t 'open of a relabelled tab mutates nothing' no_mutation
t 'open does not rename or duplicate the rewritten tab' S "tabsByCwd('$DEST1R').length === 1 && tabsByCwd('$DEST1R')[0].label === '1 · demo'"
# open with a space already present from sync
fresh; H herdr sync; : > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
t 'open after sync reuses the synced space and adds only the task tab' S "wsByLabel('group/code').length === 1 && tabsByCwd('$DEST1R').length === 1"
t 'open after sync issues no workspace create' C "!mut.some(x => x.argv[0] === 'workspace' && x.argv[1] === 'create')"
t 'open after sync issues exactly one tab create' C "mut.filter(x => x.argv[0] === 'tab' && x.argv[1] === 'create').length === 1"
# Both snapshot envelope shapes
fresh; HERDR_FAKE_ENVELOPE=wrapped H herdr open group code "$T1" --no-focus; : > "$HERDR_CALLS"; HERDR_FAKE_ENVELOPE=plain H herdr open group code "$T1" --no-focus
t 'open accepts both snapshot envelopes interchangeably' no_mutation
# repo space without a task: space only, no task tab
fresh; H herdr open group code --no-focus
t 'open <group> <repo> without a task succeeds' rc 0
t 'open <group> <repo> without a task creates only the repo space' S "wsByLabel('group/code').length === 1 && tabsByCwd('$DEST1R').length === 0"
# a pre-existing workspace that looks identical is never adopted
fresh decoy-same; H herdr open group code "$T1" --no-focus
t 'open never adopts a look-alike workspace and leaves it untouched' foreign_untouched
t 'open beside a look-alike workspace puts the task in Gojo own space' S "(() => { const tab = tabsByCwd('$DEST1R').filter(t => t.workspace_id !== 'wD'); return tab.length === 1 && tab[0].workspace_id === mineWs()[0].workspace_id; })()"

# A workspace reached through a symlink (macOS /var, /tmp, a symlinked home) is the same workspace.
ln -s "$WS" "$R/wslink"
GL() { GOJO_WORKSPACE="$R/wslink" H "$@"; }
GL worktree create group code agent/claude/160-viasym >/dev/null; D8=$(cd "$R/wslink/.worktrees/group/code/agent-claude-160-viasym" && pwd -P)
fresh; GL herdr open group code agent/claude/160-viasym --no-focus
t 'open works when the whole workspace is reached through a symlink' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2
t 'symlinked workspace: one tab keyed on the canonical worktree path' S "tabsByCwd('$D8').length === 1"
: > "$HERDR_CALLS"; GL herdr open group code agent/claude/160-viasym --no-focus
t 'symlinked workspace: rerun reuses the tab' no_mutation
# Created through one path, opened through the other: the ownership marker must still be found.
fresh; H herdr open group code agent/claude/160-viasym --no-focus
t 'a task created via a symlinked workspace path opens via the real path' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2
t 'symlinked/real path open: still exactly one tab' S "tabsByCwd('$D8').length === 1"
fresh; GL herdr open group code "$T1" --no-focus
t 'a task created via the real path opens via the symlinked workspace path' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2

# ================================================================ 4. isolation between repos and tasks
t 'second task in the same repo' mk_task group code agent/claude/124-second
t 'same task name in another repo' mk_task group other "$T1"
DEST2=$(dest group code agent/claude/124-second); DEST2R=$(cd "$DEST2" && pwd -P)
DESTO=$(dest group other "$T1"); DESTOR=$(cd "$DESTO" && pwd -P)
fresh
H herdr open group code "$T1" --no-focus; H herdr open group code agent/claude/124-second --no-focus; H herdr open group other "$T1" --no-focus
t 'two tasks in one repo get two task tabs in one space' S "wsByLabel('group/code').length === 1 && tabsByCwd('$DEST1R').length === 1 && tabsByCwd('$DEST2R').length === 1 && tabsByCwd('$DEST1R')[0].workspace_id === tabsByCwd('$DEST2R')[0].workspace_id"
t 'identical task names in different repos stay in their own spaces' S "(() => { const a = tabsByCwd('$DEST1R')[0], b = tabsByCwd('$DESTOR')[0]; return a && b && a.workspace_id !== b.workspace_id && a.label === b.label; })()"
t 'each space only holds its own repo cwds' S "(() => { const w = wsByLabel('group/other')[0]; return s.panes.filter(p => p.workspace_id === w.workspace_id).every(p => rp(p.cwd).startsWith(rp('$WS/repos/group/other')) || rp(p.cwd).startsWith(rp('$WS/.worktrees/group/other'))); })()"
t 'repo isolation: foreign objects untouched' foreign_untouched
: > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
t 'reopening a task after other repos were opened mutates nothing' no_mutation

# ================================================================ 5. open: ownership and declaration guards
fresh
expect_not_owned() { # NAME TASK [group repo]
  : > "$HERDR_CALLS"; H herdr open "${3:-group}" "${4:-code}" "$2"
  if rc_nonzero && said 'not an existing Gojo-owned task worktree' && no_mutation; then ok "$1"; else fail "$1"; cat "$R/last.log" >&2; fi
}
expect_not_owned 'open refuses a task that was never created' agent/claude/200-never
D=$(dest group code agent/claude/201-plain); mkdir -p "$D"; echo x > "$D/file"
expect_not_owned 'open refuses a plain directory at the task path' agent/claude/201-plain
# Git worktree created by hand (no Gojo marker), run from inside it
git -C "$CODE" worktree add -q -b agent/claude/202-manual "$(dest group code agent/claude/202-manual)" develop
: > "$HERDR_CALLS"; Hc "$(dest group code agent/claude/202-manual)" herdr open group code agent/claude/202-manual
if rc_nonzero && said 'not an existing Gojo-owned task worktree' && no_mutation; then ok 'open refuses an unmarked worktree even when run from inside it (cwd is not ownership)'; else fail 'open refuses an unmarked worktree even when run from inside it'; cat "$R/last.log" >&2; fi
mk_task group code agent/claude/203-nomarker; rm "$(marker_file "$CODE/.git" "$(dest group code agent/claude/203-nomarker)")"
expect_not_owned 'open refuses a worktree whose marker was removed' agent/claude/203-nomarker
mk_task group code agent/claude/204-owner; M=$(marker_file "$CODE/.git" "$(dest group code agent/claude/204-owner)")
node -e 'const f=process.argv[1],fs=require("fs"),m=JSON.parse(fs.readFileSync(f));m.created_by="someone";fs.writeFileSync(f,JSON.stringify(m))' "$M"
expect_not_owned 'open refuses a marker with created_by other than gojo' agent/claude/204-owner
mk_task group code agent/claude/205-path; M=$(marker_file "$CODE/.git" "$(dest group code agent/claude/205-path)")
node -e 'const f=process.argv[1],fs=require("fs"),m=JSON.parse(fs.readFileSync(f));m.path="/somewhere/else";fs.writeFileSync(f,JSON.stringify(m))' "$M"
expect_not_owned 'open refuses a marker recorded for a different path' agent/claude/205-path
mk_task group code agent/claude/206-branch; M=$(marker_file "$CODE/.git" "$(dest group code agent/claude/206-branch)")
node -e 'const f=process.argv[1],fs=require("fs"),m=JSON.parse(fs.readFileSync(f));m.branch="agent/claude/other";fs.writeFileSync(f,JSON.stringify(m))' "$M"
expect_not_owned 'open refuses a marker recorded for a different branch' agent/claude/206-branch
# worktree of another repository with a forged marker in this repo
DW=$(dest group code agent/claude/207-wrongrepo)
git -C "$OTHER" worktree add -q -b agent/claude/207-wrongrepo "$DW" develop
M=$(marker_file "$CODE/.git" "$DW"); mkdir -p "$(dirname "$M")"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({path:process.argv[2],branch:"agent/claude/207-wrongrepo",created_by:"gojo",base:"develop",base_ref:"develop"}))' "$M" "$DW"
expect_not_owned 'open refuses a worktree that belongs to a different repository (forged marker)' agent/claude/207-wrongrepo
# symlinked destination to a legitimate worktree
DS=$(dest group code agent/claude/208-symlink); mkdir -p "$(dirname "$DS")"; ln -s "$DEST2" "$DS"
M=$(marker_file "$CODE/.git" "$DS"); node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({path:process.argv[2],branch:"agent/claude/208-symlink",created_by:"gojo",base:"develop",base_ref:"develop"}))' "$M" "$DS"
expect_not_owned 'open refuses a symlinked task path' agent/claude/208-symlink
# declaration guards (nothing mutated whatever happens)
for spec in "undeclared:a repository that exists on disk but is not declared" "nogroup/norepo:an unknown group/repo" "absent:a declared repo whose clone is missing" "linked:a declared path that is a linked worktree, not a main checkout" "plain:a declared non-Git directory"; do
  target=${spec%%:*}; what=${spec#*:}; g=group; r=$target
  [[ $target == */* ]] && { g=${target%/*}; r=${target#*/}; }
  : > "$HERDR_CALLS"; H herdr open "$g" "$r" "$T1"
  if rc_nonzero && no_mutation; then ok "open refuses $what"; else fail "open refuses $what"; cat "$R/last.log" >&2; fi
done
# cwd never selects a repo or a task
fresh; Hc "$DEST1" herdr open group code --no-focus
t 'open from inside an owned worktree never infers the task from cwd' S "tabsByCwd('$DEST1R').length === 0"
: > "$HERDR_CALLS"; Hc "$DEST1" herdr open
t 'open with no arguments fails (cwd never selects a repo)' rc_nonzero
t 'open with no arguments makes no mutating call' no_mutation

# ================================================================ 6. create --herdr
fresh
H worktree create group code agent/claude/300-herdr --herdr
t 'create --herdr succeeds' rc 0
[[ $RC == 0 ]] || cat "$R/last.log" >&2
D3=$(dest group code agent/claude/300-herdr); D3R=$(cd "$D3" 2>/dev/null && pwd -P)
t 'create --herdr creates the Git worktree exactly once' bash -c "[[ \$(git -C '$CODE' worktree list --porcelain | grep -c '^branch refs/heads/agent/claude/300-herdr\$') == 1 && -e '$D3/.git' ]]"
t 'create --herdr writes the ownership marker' test -f "$(marker_file "$CODE/.git" "$D3")"
t 'create --herdr opens the task via Herdr (one tab at the worktree cwd, task-dir label)' S "(() => { const tabs = tabsByCwd('$D3R'); return tabs.length === 1 && tabs[0].label === 'agent-claude-300-herdr'; })()"
t 'create --herdr uses the group/code space' S "wsByLabel('group/code').length === 1"
t 'create --herdr focuses the new task tab by default' S "(() => { const tab = tabsByCwd('$D3R')[0]; return s.focus.t === tab.tab_id; })()"
t 'create --herdr leaves foreign objects alone' foreign_untouched
t 'create --herdr never targets foreign ids' no_foreign_target
H herdr open group code agent/claude/300-herdr --no-focus
t 'the Herdr-opened worktree passes gojo herdr open ownership rules and is reused' rc 0
# the same task again: Git refuses, Herdr must not duplicate anything
: > "$HERDR_CALLS"; H worktree create group code agent/claude/300-herdr --herdr
t 'create --herdr for an existing task is refused' rc_nonzero
t 'refused create --herdr produced no Herdr mutation' no_mutation
t 'refused create --herdr still leaves one tab' S "tabsByCwd('$D3R').length === 1"
# --no-focus
fresh; H worktree create group code agent/claude/301-nofocus --herdr --no-focus
t 'create --herdr --no-focus succeeds' rc 0
t 'create --herdr --no-focus leaves focus alone' S "s.focus.w === 'w1' && s.focus.t === 'w1:t1'"
# declaration guards happen before Git or Herdr is touched
fresh; H worktree create group undeclared agent/claude/302-undeclared --herdr
t '--herdr requires a declared repository' rc_nonzero
t '--herdr undeclared: no Git worktree was created' bash -c "[[ ! -e '$WS/.worktrees/group/undeclared' ]]"
t '--herdr undeclared: no Herdr mutation' no_mutation
fresh; H worktree create group linked agent/claude/303-linked --herdr
t '--herdr requires a main checkout, not a linked worktree' rc_nonzero
t '--herdr linked: nothing created' bash -c "[[ ! -e '$WS/.worktrees/group/linked' ]]"
t '--herdr linked: no Herdr mutation' no_mutation

# ---- failure handling
# Herdr unreachable before Git: no Git call at all (not even profile resolution), plain create still works afterwards.
for mode in snapshot noserver; do
  fresh; : > "$GIT_CALLS"
  if [[ $mode == snapshot ]]; then HERDR_FAKE_FAIL_SNAPSHOT=1 H worktree create group code agent/claude/310-$mode --herdr
  else HERDR_FAKE_NO_SERVER=1 H worktree create group code agent/claude/310-$mode --herdr; fi
  GITLOG=$(cat "$GIT_CALLS")
  t "Herdr unreachable ($mode): create --herdr exits non-zero" rc_nonzero
  t "Herdr unreachable ($mode): Gojo made no Git call at all" test -z "$GITLOG"
  t "Herdr unreachable ($mode): no worktree, branch or marker" bash -c "[[ ! -e '$(dest group code agent/claude/310-$mode)' ]] && ! git -C '$CODE' branch --list agent/claude/310-$mode | grep -q ."
  t "Herdr unreachable ($mode): no Herdr mutation" no_mutation
done
H worktree create group code agent/claude/310-snapshot
t 'after Herdr is back the same task can be created normally' rc 0
: > "$GIT_CALLS"; GN worktree create group code agent/claude/152-nogit --herdr
t 'missing herdr binary: create --herdr made no Git call either' test ! -s "$GIT_CALLS"
# Herdr fails AFTER Git was created: the worktree stays, the retry needs --recreate because the native create is uncertain.
fresh; HERDR_FAKE_FAIL_AT=1 H worktree create group code agent/claude/311-fail --herdr
D5=$(dest group code agent/claude/311-fail); D5R=$(cd "$D5" 2>/dev/null && pwd -P)
t 'Herdr failure after Git creation exits non-zero' rc_nonzero
t 'Herdr failure tells the user how to retry' said 'gojo herdr open group code agent/claude/311-fail'
t 'Herdr failure leaves the Git worktree, branch and marker in place' bash -c "[[ -e '$D5/.git' && -f '$(marker_file "$CODE/.git" "$D5")' && \$(git -C '$CODE' branch --list agent/claude/311-fail | wc -l | tr -d ' ') == 1 ]]"
t 'Herdr failure does not roll back the active context' test -d "$WS/.gojo/context/active/group/code/agent-claude-311-fail"
t 'Herdr failure: Git worktree exists exactly once' bash -c "[[ \$(git -C '$CODE' worktree list --porcelain | grep -c '^branch refs/heads/agent/claude/311-fail\$') == 1 ]]"
: > "$HERDR_CALLS"; H herdr open group code agent/claude/311-fail --no-focus
t 'retry without --recreate after an uncertain create needs attention (exit 1)' rc_nonzero
t 'retry without --recreate mutates nothing' no_mutation
H herdr open group code agent/claude/311-fail --no-focus --recreate
t 'gojo herdr open --recreate recovers after a Herdr failure' rc 0
t 'recovery opens exactly one task tab in one space' S "tabsByCwd('$D5R').length === 1 && wsByLabel('group/code').length === 1"
t 'recovery does not create a second Git worktree or marker' bash -c "[[ \$(git -C '$CODE' worktree list --porcelain | grep -c '^branch refs/heads/agent/claude/311-fail\$') == 1 && -f '$(marker_file "$CODE/.git" "$D5")' ]]"
: > "$HERDR_CALLS"; H herdr open group code agent/claude/311-fail --no-focus
t 'after recovery the task is idempotent again' no_mutation
# Herdr fails between the workspace and the tab: the committed workspace is reused, only the tab is uncertain
fresh; HERDR_FAKE_FAIL_AT=2 H worktree create group code agent/claude/312-partial --herdr
D7=$(dest group code agent/claude/312-partial); D7R=$(cd "$D7" 2>/dev/null && pwd -P)
t 'partial Herdr failure exits non-zero' rc_nonzero
t 'partial Herdr failure keeps the worktree' test -e "$D7/.git"
t 'partial Herdr failure left the workspace it had already created' S "wsByLabel('group/code').length === 1 && tabsByCwd('$D7R').length === 0"
: > "$HERDR_CALLS"; H herdr open group code agent/claude/312-partial --no-focus
t 'partial failure: plain retry needs attention and mutates nothing' no_mutation
H herdr open group code agent/claude/312-partial --no-focus --recreate
t 'partial failure: --recreate succeeds' rc 0
t 'partial failure: --recreate reuses the workspace and adds the one tab' S "wsByLabel('group/code').length === 1 && tabsByCwd('$D7R').length === 1"
: > "$HERDR_CALLS"; H herdr open group code agent/claude/312-partial --no-focus
t 'partial failure: idempotent after recovery' no_mutation

# ---- applied-then-error: Herdr created the object but reported failure, so Gojo cannot prove it did not apply
for kind in workspace tab; do
  fresh
  if [[ $kind == workspace ]]; then at=1; else at=2; fi
  HERDR_FAKE_FAIL_AT=$at HERDR_FAKE_FAIL_APPLIED=1 H worktree create group code agent/claude/33-$kind --herdr
  DA=$(dest group code agent/claude/33-$kind); DAR=$(cd "$DA" 2>/dev/null && pwd -P)
  t "applied-then-error ($kind): create --herdr fails but keeps the worktree" bash -c "[[ $RC != 0 && -e '$DA/.git' ]]"
  : > "$HERDR_CALLS"; H herdr open group code agent/claude/33-$kind --no-focus
  t "applied-then-error ($kind): plain retry reports attention and does not duplicate" rc_nonzero
  t "applied-then-error ($kind): plain retry mutates nothing" no_mutation
  if [[ $kind == workspace ]]; then t "applied-then-error ($kind): the native workspace that was created is left alone" S "wsByLabel('group/code').length === 1 && tabsByCwd('$DAR').length === 0"
  else t "applied-then-error ($kind): the native tab that was created is left alone" S "tabsByCwd('$DAR').length === 1"; fi
  H herdr open group code agent/claude/33-$kind --no-focus --recreate
  t "applied-then-error ($kind): --recreate is the explicit way forward" rc 0
  : > "$HERDR_CALLS"; H herdr open group code agent/claude/33-$kind --no-focus
  t "applied-then-error ($kind): idempotent afterwards" no_mutation
  t "applied-then-error ($kind): the pre-existing native object is never removed" S "s.workspaces.length >= 2 && s.tabs.length >= 3"
done

# ---- mapping write failure after a native create (state directory becomes read-only)
for kind in workspace tab; do
  fresh; mkdir -p "$R/state/herdr"; chmod 700 "$R/state/herdr"
  if [[ $kind == workspace ]]; then
    HERDR_FAKE_CHMOD_AFTER_CREATE="$R/state/herdr" H herdr open group code "$T1" --no-focus
  else
    H herdr sync >/dev/null; : > "$HERDR_CALLS"
    HERDR_FAKE_CHMOD_AFTER_CREATE="$R/state/herdr" H herdr open group code "$T1" --no-focus
  fi
  chmod 700 "$R/state/herdr"
  t "mapping-write failure ($kind): open fails loudly" rc_nonzero
  : > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
  t "mapping-write failure ($kind): next run does not blindly create again" no_mutation
  t "mapping-write failure ($kind): next run says why" bash -c "[[ $RC != 0 ]]"
done

# ---- state hardening
fresh; H herdr sync >/dev/null
SF=$R/state/herdr/mapping.json
chmod 644 "$SF"; : > "$HERDR_CALLS"; H herdr sync
t 'state file readable by others is refused' rc_nonzero
t 'insecure state file: nothing mutated' no_mutation
chmod 600 "$SF"; : > "$HERDR_CALLS"; H herdr sync
t 'state file with owner-only mode works again' rc 0
cp "$SF" "$R/mapping.good"; echo '{not json' > "$SF"; : > "$HERDR_CALLS"; H herdr sync
t 'corrupt state file is refused' rc_nonzero
t 'corrupt state file: nothing mutated' no_mutation
cp "$R/mapping.good" "$SF"; chmod 600 "$SF"
mv "$SF" "$R/mapping.real"; ln -s "$R/mapping.real" "$SF"; : > "$HERDR_CALLS"; H herdr sync
t 'symlinked state file is refused' rc_nonzero
t 'symlinked state file: nothing mutated' no_mutation
rm "$SF"; ln -s "$R/does-not-exist.json" "$SF"; : > "$HERDR_CALLS"; H herdr sync
t 'dangling symlink as state file is refused' rc_nonzero
t 'dangling symlink state file: nothing mutated' no_mutation
t 'dangling symlink state file: nothing written through it' test ! -e "$R/does-not-exist.json"
rm "$SF"; cp "$R/mapping.good" "$SF"; chmod 600 "$SF"
# a lock whose owner never wrote its identity (a creator paused mid-acquire) is never stolen
LOCKKEY=$(node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$SF")
mkdir -p "$R/state/herdr/locks/$LOCKKEY.lock"; chmod 700 "$R/state/herdr/locks" "$R/state/herdr/locks/$LOCKKEY.lock"
: > "$HERDR_CALLS"; H herdr open group code "$T1" --no-focus
t 'an ownerless lock is not stolen: open fails' rc_nonzero
t 'an ownerless lock: nothing mutated' no_mutation
t 'an ownerless lock stays in place' test -d "$R/state/herdr/locks/$LOCKKEY.lock"
rmdir "$R/state/herdr/locks/$LOCKKEY.lock"

# ================================================================ 7. concurrency
fresh
( HERDR_FAKE_SNAPSHOT_DELAY_MS=400 G herdr open group code "$T1" --no-focus >"$R/par1.log" 2>&1 ) &
( HERDR_FAKE_SNAPSHOT_DELAY_MS=400 G herdr open group code "$T1" --no-focus >"$R/par2.log" 2>&1 ) &
wait
t 'parallel opens create exactly one space' S "wsByLabel('group/code').length === 1"
t 'parallel opens create exactly one task tab' S "tabsByCwd('$DEST1R').length === 1"
fresh
( HERDR_FAKE_SNAPSHOT_DELAY_MS=400 G herdr sync >"$R/par1.log" 2>&1 ) &
( HERDR_FAKE_SNAPSHOT_DELAY_MS=400 G herdr sync >"$R/par2.log" 2>&1 ) &
wait
t 'parallel syncs create each repo space once' S "mineWs().map(w => w.label).sort().join() === 'group/code,group/other'"

# ================================================================ 8. global protocol guarantees across every scenario
cat "$HERDR_CALLS" >> "$ALL_CALLS"; cp "$ALL_CALLS" "$HERDR_CALLS"
t 'every Herdr call is one of the documented native commands' C "c.every(x => ['--version','api snapshot','workspace create','tab create','tab rename','workspace focus','tab focus'].includes(x.argv.slice(0, x.argv[0] === '--version' ? 1 : 2).join(' ')))"
t 'no call uses herdr worktree, --trust-repository or --env' C "c.every(x => !x.argv.includes('worktree') && !x.argv.includes('--trust-repository') && !x.argv.includes('--env'))"
t 'no call runs commands in panes, splits, closes, starts agents or servers' C "c.every(x => !['pane','agent','server','close'].includes(x.argv[0]) && !x.argv.includes('close') && !x.argv.includes('run') && !x.argv.includes('send-text') && !x.argv.includes('send-keys') && !x.argv.includes('split'))"
t 'no bare herdr invocation' C "c.every(x => x.argv.length > 0)"
t 'every create call passes an absolute --cwd and a --label' C "c.filter(x => x.argv[1] === 'create').every(x => x.argv[x.argv.indexOf('--cwd') + 1]?.startsWith('/') && x.argv.includes('--label'))"
t 'every create call states focus explicitly (never relies on the Herdr default)' C "c.filter(x => x.argv[1] === 'create').every(x => x.argv.includes('--focus') || x.argv.includes('--no-focus'))"
t 'Herdr was never started or installed through Homebrew' bash -c "[[ ! -s '$BREW_CALLS' ]]"

if (( failures )); then echo "FAIL: $failures herdr test(s) failed, $pass passed" >&2; exit 1; fi
echo "PASS: $pass herdr tests"
