#!/bin/bash
# 0.39.0, security condition C1: gojo (JS) and the engine agree, case by case, on which
# client URLs are gateway-owned. tests/fixtures/owned-url-cases.json holds each URL with
# its expected answers:
#   owned      engine _owned_route_url(base, name, url) and JS gatewayOwnedForms(name, {url}, base)
#              (exact raw-string match: base + /<n>, /mcp/<n> or /profile/<valid name>/mcp/<n>)
#   entry_any  JS isGatewayEntryAt(name, {url}, base), which also accepts localhost/[::1] on the port
#   entry_one  the same with { profile: 'one' }: another profile's entry is not registered
# Both sides must match the expected value, and so each other.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# Guard: R is deleted on exit, so it must be our own fresh temp directory, never the
# checkout or the directory the suite started in.
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-owned-parity.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
R_START_PWD=$PWD
r_ok() {
  [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-owned-parity.?????? \
     && $R != / && $R != "$R_START_PWD" && $R != "$SOURCE" && $SOURCE != "$R"/* && $R_START_PWD != "$R"/* ]]
}
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || exit 1
cleanup() { r_ok && rm -rf "$R"; }
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 129' HUP; trap 'exit 130' INT
export HOME="$R/home" XDG_CONFIG_HOME="$R/home/.config" CODEX_HOME="$R/home/.codex" CLAUDE_CONFIG_DIR="$R/home/.claude"
mkdir -p "$HOME" || exit 1
cd "$R" || exit 1
CASES="$SOURCE/tests/fixtures/owned-url-cases.json"
PASS=0 FAILS=0 N=0
ok() { N=$((N + 1)); PASS=$((PASS + 1)); echo "ok $N - $1"; }
fail() { N=$((N + 1)); FAILS=$((FAILS + 1)); echo "not ok $N - $1"; }

node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const [src, file] = process.argv.slice(1);
const cs = await import(pathToFileURL(`${src}/src/mcp/client-servers.mjs`).href);
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
console.log(JSON.stringify(doc.cases.map(({ name, url }) => ({
  owned: cs.gatewayOwnedForms(name, { url }, doc.base).length > 0,
  entry_any: cs.isGatewayEntryAt(name, { url }, doc.base),
  entry_one: cs.isGatewayEntryAt(name, { url }, doc.base, { profile: doc.profile }),
}))));' "$SOURCE" "$CASES" > "$R/js.json" 2> "$R/js.err" \
  && ok 'JS: gatewayOwnedForms and isGatewayEntryAt answered every case' || { cat "$R/js.err"; fail 'JS side'; }

python3 -I -B -c '
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gojo_engine_parity", sys.argv[1])
eng = importlib.util.module_from_spec(spec)
spec.loader.exec_module(eng)
doc = json.load(open(sys.argv[2], encoding="utf-8"))
print(json.dumps([bool(eng._owned_route_url(doc["base"], c["name"], c["url"])) for c in doc["cases"]]))
' "$SOURCE/mcp/engine.py" "$CASES" > "$R/py.json" 2> "$R/py.err" \
  && ok 'engine: _owned_route_url answered every case' || { cat "$R/py.err"; fail 'engine side'; }

python3 -I -c '
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
js = json.load(open(sys.argv[2], encoding="utf-8"))
py = json.load(open(sys.argv[3], encoding="utf-8"))
cases = doc["cases"]
if not (len(cases) == len(js) == len(py)) or len(cases) < 37:
    print(f"not ok - case counts differ or too few: {len(cases)} {len(js)} {len(py)}")
    sys.exit(1)
bad = 0
for c, j, p in zip(cases, js, py):
    want = (c["owned"], c["entry_any"], c["entry_one"])
    got_js = (j["owned"], j["entry_any"], j["entry_one"])
    if got_js != want or p != c["owned"] or p != j["owned"]:
        bad += 1
        name, url = c["name"], c["url"]
        print(f"#   {name} {url!r}: want owned/any/one={want} js={got_js} engine owned={p}")
    if c["entry_one"] and not c["entry_any"] or c["owned"] and not c["entry_any"]:
        bad += 1
        print(f"#   fixture inconsistent: {c}")
owned = sum(1 for c in cases if c["owned"])
print(f"# {len(cases)} cases, {owned} owned, {bad} mismatches")
sys.exit(1 if bad or owned < 5 or owned == len(cases) else 0)
' "$CASES" "$R/js.json" "$R/py.json" \
  && ok 'C1: JS and the engine agree with the expected ownership on every case (positive controls included)' \
  || fail 'C1 ownership parity'

echo "PASS: $PASS of $N"
[[ $FAILS == 0 ]]
