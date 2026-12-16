#!/bin/bash
# Run every suite. Suites are isolated (own mktemp HOME/state, random gateway
# ports), so they run in parallel; each suite's output is buffered and printed
# whole, in the order below, followed by per-suite wall times (slowest first).
#   GOJO_TEST_JOBS=1 bash tests/run.sh       # serial, like the old runner
#   bash tests/run.sh security herdr          # only the named suites
# Compatible with macOS /bin/bash 3.2 (no wait -n, no associative arrays).
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
SUITES=(release-version help command-contract color new-workspace clone parallel-clone init trust trust-cli ci-workflows workspace-branches worktree-lifecycle task-start finish-plan task-context mcpb-sources repo-update workspaces-registry mcp-clients mcp-catalogs setup-optional-tools init-profile mcp-move schema-files herdr git-state superproject publish-json security ssh ssh-per-host ssh-reuse-keys wiki-artifacts agent-identity artifacts-worktrees repo-declaration submodule-default tasks agent-skills plugin engine gateway-auth pilot-metrics provider-smoke new-resume finish-apply-gates strict doctor-offline plugin-hooks)
[[ $# -gt 0 ]] && SUITES=("$@")
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
jobs_max=${GOJO_TEST_JOBS:-$cpus}
[[ $jobs_max =~ ^[1-9][0-9]*$ ]] || { echo "GOJO_TEST_JOBS must be a positive integer" >&2; exit 2; }
OUT=$(mktemp -d "${TMPDIR:-/tmp}/gojo-run.XXXXXX")
trap 'rm -rf "$OUT"' EXIT
now() { python3 -I -c 'import time; print(f"{time.time():.1f}")'; }
start_all=$(now)

run_one() { # run_one SUITE: output, exit status and duration into $OUT
  local suite=$1 t0 rc
  t0=$(now)
  bash "./$suite.test.sh" > "$OUT/$suite.log" 2>&1 < /dev/null; rc=$?
  printf '%s\n' "$rc" > "$OUT/$suite.rc"
  python3 -I -c 'import sys,time; print(f"{time.time()-float(sys.argv[1]):.1f}")' "$t0" > "$OUT/$suite.secs"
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
