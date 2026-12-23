#!/bin/bash
# The workspace copies of domain.schema.json and domain.lock.schema.json:
# created stamped, refreshed by sync when stale, never rewritten by a frozen
# sync, never downgraded by an older gojo, and reported by doctor. Private
# bundle copy of the CLI, isolated HOME/state, no network, no gateway.
set -uo pipefail

SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-schema-files.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
# Guard: R is deleted on exit, so it must be this run's own fresh temp directory, never
# the checkout or the directory the suite started in (an empty R once resolved to $PWD).
R_START_PWD=$PWD
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-schema-files.?????? && $R != / && $R != "$R_START_PWD" && $R_START_PWD != "$R"/* ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
B=$R/bundle
mkdir -p "$B" "$R/home" "$R/ws"
cd "$SOURCE" || exit 1
cp gojo.mjs package.json domain.example.json domain.schema.json domain.lock.schema.json .env.example "$B/"
cp -R profiles mcp skills src "$B/"
export HOME="$R/home" GOJO_STATE_DIR="$R/state" GOJO_CONFIG_HOME="$R/config" GOJO_WORKSPACE_HOME="$R/gojohome"
export GOJO_SECRETS_FILE="$R/secrets.json" CLAUDE_CONFIG_DIR="$R/home/.claude" GOJO_MCP_PORT=39961
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@example.invalid
unset GOJO_WORKSPACE GOJO_PROFILE

G() { node "$B/gojo.mjs" "$@"; }
pass=0
ok() { pass=$((pass+1)); echo "ok $pass - $1"; }
fail() { echo "not ok - $1" >&2; exit 1; }
W=$R/ws
S=$W/domain.schema.json
L=$W/domain.lock.schema.json
VERSION=$(node -p 'require(process.argv[1]).version' "$B/package.json")
sync() { G sync --workspace "$W" --no-plugins --no-mcp "$@"; }
sum() { cksum < "$1"; }
# edit FILE JS: mutate the parsed schema (variable j) and write it back
edit() { node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,"utf8"));'"$2"';fs.writeFileSync(f,JSON.stringify(j,null,2)+"\n")' "$1"; }
stamp() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).$comment||""' "$1"; }
has_tools() { node -p '!!JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).properties.tools' "$1"; }
same_content() { node -e 'const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const b=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));delete a.$comment;delete b.$comment;process.exit(JSON.stringify(a)===JSON.stringify(b)?0:1)' "$1" "$2"; }
doctor_rows() { G doctor --json --workspace "$W" 2>/dev/null | node -e 'let t=require("fs").readFileSync(0,"utf8");const j=JSON.parse(t.slice(t.indexOf("{")));for(const r of j.checks)if(/domain(\.lock)?\.schema\.json/.test(r.text))console.log(r.level+"|"+r.text.replace(/\s+/g," "))'; }

# 1. init creates both copies, stamped with this gojo, same content as the bundled schemas
cd "$W" && G init --no-plugins > "$R/init.log" 2>&1 < /dev/null || { cat "$R/init.log"; fail 'init'; }
[[ -f $S && -f $L ]] && ok 'init creates domain.schema.json and domain.lock.schema.json' || { cat "$R/init.log"; fail 'copies missing'; }
[[ $(stamp "$S") == "written by gojo $VERSION" && $(stamp "$L") == "written by gojo $VERSION" ]] && ok 'each copy records the gojo that wrote it' || fail "stamps: $(stamp "$S") / $(stamp "$L")"
same_content "$S" "$B/domain.schema.json" && same_content "$L" "$B/domain.lock.schema.json" && ok 'the stamp is the only difference from the bundled schemas' || fail 'content differs'

# 2. doctor: current copies are ok rows
rows=$(doctor_rows)
[[ $(grep -c '^ok|' <<< "$rows") == 2 ]] && ok 'doctor reports both copies as matching' || { echo "$rows"; fail 'doctor current'; }

# 3. a current copy is not rewritten and sync says nothing
before=$(sum "$S")
sync > "$R/s1.log" 2>&1 || { cat "$R/s1.log"; fail 'sync'; }
[[ $(sum "$S") == "$before" ]] && ! grep -Eq 'refreshed|created domain\.' "$R/s1.log" && ok 'sync leaves a current copy byte-identical and silent' || { cat "$R/s1.log"; fail 'current copy touched'; }

# 4. an unstamped copy with the same content (an older gojo wrote it) is left alone: no churn on upgrade
cp "$B/domain.schema.json" "$S"; before=$(sum "$S")
sync > "$R/s2.log" 2>&1 || { cat "$R/s2.log"; fail 'sync unstamped'; }
[[ $(sum "$S") == "$before" ]] && ok 'an unstamped copy that already matches is not rewritten just to add a stamp' || fail 'unstamped copy rewritten'

# 5. a stale copy: doctor warns (never fails), frozen sync leaves it, sync refreshes once
edit "$S" 'delete j.properties.tools; delete j.$comment'
rows=$(doctor_rows)
grep -Fq 'warn|domain.schema.json is out of date' <<< "$rows" && ok 'doctor warns about a stale copy' || { echo "$rows"; fail 'doctor stale'; }
G doctor --workspace "$W" > "$R/d.log" 2>&1; rc=$?
[[ $rc == 0 ]] && ok 'a stale copy is a warning, not a doctor failure' || { cat "$R/d.log"; fail "doctor exit $rc"; }
before=$(sum "$S")
sync --frozen > "$R/frozen.log" 2>&1 || true
[[ $(sum "$S") == "$before" && $(has_tools "$S") == false ]] && ok 'sync --frozen never rewrites an existing copy' || fail 'frozen rewrote'
sync > "$R/s3.log" 2>&1 || { cat "$R/s3.log"; fail 'sync refresh'; }
[[ $(has_tools "$S") == true && $(stamp "$S") == "written by gojo $VERSION" ]] && grep -Fq "refreshed domain.schema.json (gojo $VERSION)" "$R/s3.log" && ok 'sync refreshes a stale copy, stamps it and says so' || { cat "$R/s3.log"; fail 'not refreshed'; }
same_content "$S" "$B/domain.schema.json" && ok 'the refreshed copy matches the bundled schema' || fail 'refreshed content wrong'
before=$(sum "$S"); sync > "$R/s4.log" 2>&1
[[ $(sum "$S") == "$before" ]] && ! grep -q refreshed "$R/s4.log" && ok 'refreshing is idempotent: the next sync is a no-op' || fail 'second sync rewrote'

# 6. a copy stamped by an older gojo is refreshed; one stamped by a newer gojo is protected
edit "$S" 'delete j.properties.tools; j.$comment="written by gojo 0.1.0"'
sync > "$R/s5.log" 2>&1
[[ $(has_tools "$S") == true ]] && ok 'a copy written by an older gojo is refreshed' || fail 'older stamp not refreshed'
edit "$S" 'delete j.properties.tools; j.$comment="written by gojo 99.0.0"'
before=$(sum "$S")
sync > "$R/s6.log" 2>&1 || { cat "$R/s6.log"; fail 'sync newer'; }
[[ $(sum "$S") == "$before" ]] && ! grep -q refreshed "$R/s6.log" && ok 'a copy written by a newer gojo is never overwritten (no ping-pong between teammates)' || fail 'newer copy overwritten'
rows=$(doctor_rows)
grep -Fq 'ok|domain.schema.json was written by gojo 99.0.0, newer than this gojo' <<< "$rows" && ok 'doctor says the copy is from a newer gojo and suggests updating' || { echo "$rows"; fail 'doctor newer'; }
node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));j.$comment="written by gojo 99.0.0";fs.writeFileSync(process.argv[1],JSON.stringify(j,null,2)+"\n")' "$S" "$B/domain.schema.json"
before=$(sum "$S"); sync > /dev/null 2>&1
[[ $(sum "$S") == "$before" ]] && grep -Fq 'ok|domain.schema.json matches this gojo' <<< "$(doctor_rows)" && ok 'a newer stamp on identical content is simply current' || fail 'newer identical'

# 7. a missing copy is restored; an unreadable one is replaced; the lock schema follows the same rules
rm "$S" "$L"
sync > "$R/s7.log" 2>&1 || { cat "$R/s7.log"; fail 'sync restore'; }
[[ -f $S && -f $L ]] && grep -Fq 'created domain.schema.json' "$R/s7.log" && grep -Fq 'created domain.lock.schema.json' "$R/s7.log" && ok 'sync restores a deleted copy of either schema' || { cat "$R/s7.log"; fail 'not restored'; }
rm "$S"
grep -Fq 'warn|domain.schema.json is missing' <<< "$(doctor_rows)" && ok 'doctor warns about a missing copy' || fail 'doctor missing'
sync > /dev/null 2>&1
printf '{ not json' > "$L"
sync > "$R/s8.log" 2>&1 || { cat "$R/s8.log"; fail 'sync unreadable'; }
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$L" && same_content "$L" "$B/domain.lock.schema.json" && grep -Fq 'refreshed domain.lock.schema.json' "$R/s8.log" && ok 'an unreadable copy is replaced by the bundled schema' || { cat "$R/s8.log"; fail 'unreadable not replaced'; }
edit "$L" 'j.$comment="written by gojo 0.0.1"; delete j.properties.engine'
sync > /dev/null 2>&1
same_content "$L" "$B/domain.lock.schema.json" && ok 'the lock schema copy is refreshed like the manifest schema' || fail 'lock schema not refreshed'

# 8. version ordering used by the downgrade guard
node --input-type=module -e '
const { compareVersions: c } = await import(`file://${process.argv[1]}`);
const t=(a,b,w)=>{ if(c(a,b)!==w){ console.error(`compareVersions(${a},${b}) = ${c(a,b)}, want ${w}`); process.exit(1);} };
t("0.21.1","0.21.0",1); t("0.21.0","0.21.1",-1); t("0.21.1","0.21.1",0); t("0.9.0","0.10.0",-1);
t("1.0.0-rc.1","1.0.0",-1); t("1.0.0","1.0.0-rc.1",1); t("1.0.0-rc.1","1.0.0-rc.2",-1); t("garbage","1.0.0",0);
' "$B/src/domain/schema-files.mjs" > "$R/cmp.log" 2>&1 || { cat "$R/cmp.log"; fail 'version ordering'; }
ok 'version ordering handles minor/major numbers and pre-releases'

! pgrep -f "$R/state/gateway/engine.py" > /dev/null && ok 'no gateway was started' || { pkill -f "$R/state/gateway/engine.py"; fail 'a gateway was left running'; }
echo "PASS: $pass schema-files tests"
