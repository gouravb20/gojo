#!/bin/bash
# gojo mcp bundle build: a bundle source directory becomes a .mcpb the engine
# accepts, named <name>-<version>-<sha8>.mcpb, byte-identical on a rebuild, with
# normalized entries; unsafe or invalid sources are refused and leave no file.
set -uo pipefail
# Never the user's real gateway (default port 3100): a port of our own, no inherited gateway URL.
export GOJO_MCP_PORT=$(python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()'); unset GOJO_MCP_GATEWAY

R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-bundle-build.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-bundle-build.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R="$(dirname "$R")/$(basename "$R")" && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '[[ "${KEEP:-}" == 1 ]] || { r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle; mkdir -p "$B" "$R/home" "$R/ws" "$R/out"
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_WORKSPACE="$R/ws"
unset GOJO_PROFILE GOJO_CONFIG_HOME
G() { node "$B/gojo.mjs" "$@"; }
pass=0; ok() { pass=$((pass+1)); echo "ok $pass - $1"; }; fail() { echo "not ok - $1" >&2; exit 1; }
sha() { python3 -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$1"; }

# A bundle source: manifest, a server, a nested file, an executable, junk that must be skipped.
S=$R/src-echo
mkdir -p "$S/server/lib" "$S/.git"
python3 -I - "$S" <<'PY'
import json, sys
s = sys.argv[1]
json.dump({"manifest_version": "0.3", "name": "echo-src", "display_name": "Echo Source", "version": "2.1.0",
  "description": "built from a source directory", "author": {"name": "tests"},
  "server": {"type": "python", "entry_point": "server/main.py",
             "mcp_config": {"command": "python3", "args": ["${__dirname}/server/main.py"]}},
  "tools": [{"name": "ping"}]}, open(f"{s}/manifest.json", "w"), indent=2)
PY
printf 'print("hi")\n' > "$S/server/main.py"
printf 'x = 1\n' > "$S/server/lib/helper.py"
printf '#!/bin/sh\necho run\n' > "$S/server/run.sh"; chmod 755 "$S/server/run.sh"
printf 'junk' > "$S/.DS_Store"; printf 'ref' > "$S/.git/HEAD"

# 1. build: name, hash and the engine's own reading
G mcp bundle build "$S" --out "$R/out" > "$R/b1.log" 2>&1 || { cat "$R/b1.log"; fail 'build failed'; }
F=$(ls "$R/out"/*.mcpb 2>/dev/null | head -1)
[[ -n $F ]] && SHA=$(sha "$F") && [[ $(basename "$F") == "echo-src-2.1.0-${SHA:0:8}.mcpb" ]] \
  && ok 'the bundle is named <name>-<version>-<sha8>.mcpb after its own hash' || { cat "$R/b1.log"; ls "$R/out"; fail 'file name'; }
grep -Fq "sha256:    $SHA" "$R/b1.log" && grep -Fq "\"mcpb\": \"./bundles/$(basename "$F")\", \"sha256\": \"$SHA\"" "$R/b1.log" \
  && ok 'the output prints the catalog pin for that exact file' || { cat "$R/b1.log"; fail 'pin line'; }
G mcp bundle inspect "$F" > "$R/i1.log" 2>&1 && grep -Fq 'Echo Source 2.1.0' "$R/i1.log" && grep -Fq "sha256:    $SHA" "$R/i1.log" \
  && ok 'gojo mcp bundle inspect (the engine) reads it back with the same sha256' || { cat "$R/i1.log"; fail 'inspect'; }

# 2. the archive is what we claim: valid zip, sorted, junk skipped, fixed timestamps, exec bit kept
python3 -I - "$F" <<'PY' && ok 'a standard zip reader accepts it: entries sorted, junk skipped, timestamps fixed, 0755 only on the executable' || fail 'archive layout'
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
names = [i.filename for i in z.infolist()]
assert names == sorted(names, key=lambda n: n.encode()), names
assert names == ["manifest.json", "server/lib/helper.py", "server/main.py", "server/run.sh"], names
assert all(i.date_time == (1980, 1, 1, 0, 0, 0) for i in z.infolist())
modes = {i.filename: (i.external_attr >> 16) & 0o777 for i in z.infolist()}
assert modes["server/run.sh"] == 0o755 and modes["server/main.py"] == 0o644, modes
assert z.read("server/main.py") == b'print("hi")\n'
PY

# 3. a rebuild changes nothing, even after the files are touched
sleep 1; touch "$S/server/main.py" "$S/manifest.json"
G mcp bundle build "$S" --out "$R/out" > "$R/b2.log" 2>&1 || { cat "$R/b2.log"; fail 'rebuild'; }
[[ $(ls "$R/out"/*.mcpb | wc -l | tr -d ' ') == 1 && $(sha "$F") == "$SHA" ]] && grep -Fq 'already built' "$R/b2.log" \
  && ok 'a rebuild of unchanged content is byte-identical (touching files changes nothing)' || { cat "$R/b2.log"; fail 'rebuild identical'; }

# 4. changing a file changes the hash and the name; the old file stays for pins that still use it
printf 'print("changed")\n' > "$S/server/main.py"
G mcp bundle build "$S" --out "$R/out" > "$R/b3.log" 2>&1 || { cat "$R/b3.log"; fail 'rebuild after change'; }
[[ $(ls "$R/out"/*.mcpb | wc -l | tr -d ' ') == 2 && -f $F ]] && ok 'changed content gets a new name; the earlier build stays' || { ls "$R/out"; fail 'new hash name'; }

# 5. the default output directory is the current one
( cd "$R/ws" && G mcp bundle build "$S" > "$R/b4.log" 2>&1 ) && ls "$R/ws"/echo-src-2.1.0-*.mcpb > /dev/null 2>&1 \
  && ok 'without --out the bundle is written to the current directory' || { cat "$R/b4.log"; fail 'default out'; }

# 6. refusals leave nothing behind
refuse() { # <label> <pattern> <args...>
  local label=$1 pattern=$2; shift 2
  G mcp bundle build "$@" > "$R/r.log" 2>&1 && { cat "$R/r.log"; fail "$label was accepted"; }
  grep -Fq -- "$pattern" "$R/r.log" && ok "$label" || { cat "$R/r.log"; fail "$label (message)"; }
}
mkdir -p "$R/empty" "$R/refuse-out"
refuse 'a directory without manifest.json is refused' 'no manifest.json' "$R/empty" --out "$R/refuse-out"
refuse 'a missing source is refused' 'is not a directory' "$R/nope" --out "$R/refuse-out"
S2=$R/src-link; cp -R "$S" "$S2"; ln -s main.py "$S2/server/alias.py"
refuse 'a symlink in the source is refused' 'symbolic link' "$S2" --out "$R/refuse-out"
S3=$R/src-bad; cp -R "$S" "$S3"
python3 -I - "$S3" <<'PY'
import json, sys
p = sys.argv[1] + "/manifest.json"; m = json.load(open(p)); m["server"]["type"] = "ruby"; json.dump(m, open(p, "w"))
PY
refuse 'a manifest the engine would reject is refused' 'unsupported server.type' "$S3" --out "$R/refuse-out"
[[ -z $(ls "$R/refuse-out") ]] && ok 'and none of the refused builds left a file' || { ls "$R/refuse-out"; fail 'leftover file'; }
refuse 'an output directory inside the source is refused' 'would pack itself' "$S" --out "$S/dist"
refuse 'no source argument prints the usage' 'usage: gojo mcp bundle build'

echo "PASS: $pass bundle-build tests"
