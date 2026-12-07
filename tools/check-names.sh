#!/bin/bash
# Report names that are used but not defined or imported in gojo's JavaScript.
# In a codebase with no build step, a missing name only fails at run time and
# only on the path that uses it; run this after moving code between files.
#   bash tools/check-names.sh        # exit 1 and list problems, if any
# Needs the TypeScript compiler (tsc) on PATH; it only reads the files.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
command -v tsc > /dev/null || { echo 'tsc not found (npm i -g typescript)' >&2; exit 2; }
# Globals that Node provides at run time but tsc cannot see without @types/node.
NODE_GLOBALS='process|Buffer|URL|URLSearchParams|TextDecoder|TextEncoder|fetch|AbortSignal|AbortController|setTimeout|clearTimeout|setInterval|clearInterval|setImmediate|queueMicrotask|structuredClone|require|__dirname|__filename|global|globalThis|console|performance|Response|Request|Headers|FormData|Blob|atob|btoa'
out=$(tsc --allowJs --checkJs --noEmit --skipLibCheck --strict false --target es2022 \
  --module nodenext --moduleResolution nodenext --lib es2023 --types '' \
  gojo.mjs src/*.mjs src/*/*.mjs tools/*.mjs 2>&1)
# TS2304/TS2552 cannot find name; TS2591/TS2580 a name tsc thinks needs Node
# types; TS2593 tsc's "install a test-runner's types" hint, which is how it
# reports a missing describe/it/expect; TS2448/TS2454/TS2729 used before
# declaration or assignment; TS2305/TS2724 importing a name a module does not
# export; TS2307 a missing module; TS1xxx a syntax error, which makes tsc stop
# the semantic checks for the whole run, so it must fail loudly.
problems=$(printf '%s\n' "$out" | grep -E 'error TS(2304|2552|2591|2593|2580|2448|2454|2729|2305|2724|2307|2614|1[0-9][0-9][0-9]):' \
  | grep -Ev "name '(($NODE_GLOBALS)|node:[^']+)'")
if [[ -n $problems ]]; then printf '%s\n' "$problems"; exit 1; fi
echo 'check-names: every name used is defined or imported'
