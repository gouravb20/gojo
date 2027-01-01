#!/bin/bash
# Run every suite. Suites are isolated (own mktemp HOME/state, random gateway
# ports), so they run in parallel; each suite's output is buffered and printed
# whole, in the order below, followed by per-suite wall times (slowest first).
#   GOJO_TEST_JOBS=1 bash tests/run.sh       # serial, like the old runner
#   bash tests/run.sh security herdr          # only the named suites
#   GOJO_TEST_SUITE_TIMEOUT=600 bash tests/run.sh  # per-suite limit in seconds (default 1200)
# A suite still running at its limit is stopped (with its child processes) and
# fails. One line per finished suite goes to stderr as it finishes, so a CI log
# shows progress even while a suite hangs.
# Compatible with macOS /bin/bash 3.2 (no wait -n, no associative arrays).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
# gojo start reads a work item's title with az or gh; a suite must never reach a real tracker.
export GOJO_TITLE_LOOKUP=0
# A suite must never reach the user's real gateway (default port 3100): every
# suite gets its own ephemeral GOJO_MCP_PORT below (suites that pick their own
# override it), and no inherited gateway URL.
unset GOJO_MCP_GATEWAY
# Nor the user's real client configs: shells here may export CLAUDE_CONFIG_DIR (the real
# ~/.claude) or CODEX_HOME, which would override a suite's temp HOME.
unset CLAUDE_CONFIG_DIR CODEX_HOME
SUITES=(release-version help command-contract color new-workspace clone parallel-clone init trust trust-cli trust-source clone-consent clone-setup az-extension artifacts-gateway repo-follow autoupdate ci-workflows workspace-branches worktree-lifecycle task-base task-start finish-plan task-context mcpb-sources bundle-build repo-update workspaces-registry mcp-clients mcp-catalogs setup-optional-tools init-profile mcp-move schema-files herdr git-state superproject publish-json security ssh ssh-per-host ssh-reuse-keys wiki-artifacts agent-identity artifacts-worktrees repo-declaration submodule-default tasks agent-skills heal skill-listing plugin plugin-install engine gateway-auth pilot-metrics provider-smoke new-resume finish-apply-gates strict doctor-offline git-profile plugin-hooks console-gateway console-bridge mcp-client-state artifacts-control artifacts-workspaces console-ui console-env destructive-guard temp-guard profile-urls mcp-profiles owned-url-parity gojo-branch gojo-branch-guards workspace-owner layout context-layers docs-command docs-command-scratch docs-command-team docs-command-merge docs-command-faults docs-guard org-artifacts org-artifacts-publish org-artifacts-workspaces docs-view org-workflow planted-repositories)
[[ $# -gt 0 ]] && SUITES=("$@")
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
jobs_max=${GOJO_TEST_JOBS:-$cpus}
[[ $jobs_max =~ ^[1-9][0-9]*$ ]] || { echo "GOJO_TEST_JOBS must be a positive integer" >&2; exit 2; }
suite_timeout=${GOJO_TEST_SUITE_TIMEOUT:-1200}
[[ $suite_timeout =~ ^[1-9][0-9]*$ ]] || { echo "GOJO_TEST_SUITE_TIMEOUT must be a positive integer (seconds)" >&2; exit 2; }
OUT=$(mktemp -d "${TMPDIR:-/tmp}/gojo-run.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: OUT is deleted on exit, so it must be this run's own fresh temp directory,
# never tests/ or the directory the runner started in.
OUT_START_PWD=$PWD
out_ok() { [[ -n ${OUT:-} && -d $OUT && ! -L $OUT && ${OUT##*/} == gojo-run.?????? && $OUT != / && $OUT != "$OUT_START_PWD" && $OUT_START_PWD != "$OUT"/* ]]; }
out_ok || { echo "refusing temp dir '${OUT:-}'" >&2; exit 1; }
trap 'out_ok && rm -rf "$OUT"' EXIT
now() { python3 -I -c 'import time; print(f"{time.time():.1f}")'; }
free_port() { # a bound-then-closed loopback port, never 3100
  python3 -I -c 'import socket
while True:
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close()
    if p != 3100: print(p); break'
}
start_all=$(now)

kill_tree() { # kill_tree PID SIGNAL: the process and every descendant, children first
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child" "$2"; done
  kill "-$2" "$1" 2>/dev/null
}

run_one() { # run_one SUITE: output, exit status and duration into $OUT
  local suite=$1 t0 rc pid watchdog
  t0=$(now)
  GOJO_MCP_PORT=$(free_port) bash "./$suite.test.sh" > "$OUT/$suite.log" 2>&1 < /dev/null &
  pid=$!
  # `&&`, not `;`: kill_tree stops children first, so cancelling the watchdog kills its sleep before
  # the subshell; with `;` the subshell could still mark a suite that finished in seconds as timed out.
  ( sleep "$suite_timeout" && { : > "$OUT/$suite.timedout"; kill_tree "$pid" TERM; sleep 5; kill_tree "$pid" KILL; } ) > /dev/null 2>&1 &
  watchdog=$!
  wait "$pid"; rc=$?
  kill_tree "$watchdog" TERM
  wait "$watchdog" 2> /dev/null # reap it quietly (no "Terminated" job notice)
  if [[ -e $OUT/$suite.timedout ]]; then
    rc=124
    printf '\nnot ok - %s timed out after %s s (GOJO_TEST_SUITE_TIMEOUT) and was stopped\n' "$suite" "$suite_timeout" >> "$OUT/$suite.log"
  fi
  printf '%s\n' "$rc" > "$OUT/$suite.rc"
  python3 -I -c 'import sys,time; print(f"{time.time()-float(sys.argv[1]):.1f}")' "$t0" > "$OUT/$suite.secs"
  printf '[run] %-22s %s (%s s)\n' "$suite" "$([[ $rc == 0 ]] && echo ok || echo "FAILED exit $rc")" "$(cat "$OUT/$suite.secs")" >&2
}

running() { jobs -rp | wc -l | tr -d ' '; }
for suite in "${SUITES[@]}"; do
  [[ -f "./$suite.test.sh" ]] || { echo "no such suite: $suite" >&2; exit 2; }
  while (( $(running) >= jobs_max )); do sleep 0.2; done
  run_one "$suite" &
done
wait

status=0
for suite in "${SUITES[@]}"; do
  echo "== $suite"
  cat "$OUT/$suite.log"
  rc=$(cat "$OUT/$suite.rc" 2>/dev/null || echo 1)
  [[ $rc == 0 ]] || { status=1; echo "FAIL: $suite (exit $rc)"; }
done
echo
echo "== timings (wall seconds, $jobs_max parallel jobs; total $(python3 -I -c 'import sys,time; print(f"{time.time()-float(sys.argv[1]):.0f}")' "$start_all") s)"
for suite in "${SUITES[@]}"; do
  rc=$(cat "$OUT/$suite.rc" 2>/dev/null || echo 1)
  printf '%8s  %-22s %s\n' "$(cat "$OUT/$suite.secs" 2>/dev/null || echo '?')" "$suite" "$([[ $rc == 0 ]] && echo ok || echo FAILED)"
done | sort -rn
exit "$status"
