#!/bin/bash
# Static check: every temp directory a shell suite makes with mktemp -d is guarded
# before anything deletes it, kills by it or resolves it (2026-12-23: a failed mktemp
# left R empty, `cd "$R" && pwd -P` turned that into $PWD, and the EXIT trap deleted
# the checkout). For each `VAR=$(mktemp -d ...)` in tests/*.sh:
#   - a failed mktemp exits;
#   - a check function tests VAR non-empty, a directory, not a symlink and named after
#     the suite's own mktemp template, and is called right after the mktemp;
#   - every re-resolve of VAR (cd/pwd, realpath, dirname/basename) exits on failure;
#   - every `rm -rf "$VAR"` runs only behind that check;
#   - a pgrep on VAR matches "$VAR/" only, behind that check.
# Reads files only: no temp directory, no gojo, no network.
set -uo pipefail
SOURCE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
pass=0; failed=0
ok() { pass=$((pass+1)); echo "ok $((pass+failed)) - $1"; }
bad() { failed=$((failed+1)); echo "not ok $((pass+failed)) - $1" >&2; }
CHECK=$(cat <<'PY'
import re, sys
from pathlib import Path

MKTEMP = re.compile(r'^\s*(?:local\s+)?([A-Za-z_]\w*)=\$\(mktemp -d "\$\{TMPDIR:-/tmp\}/(gojo-[A-Za-z0-9-]+)\.XXXXXX"\)(.*)$')
EXITS = re.compile(r'\|\|\s*\{[^}]*\bexit 1;?\s*\}\s*$')

def problems(name, text):
    out = []
    lines = text.split("\n")
    code = [l for l in lines if not l.lstrip().startswith("#")]
    found = 0
    for i, line in enumerate(lines):
        if line.lstrip().startswith("#") or "mktemp -d" not in line:
            continue
        m = MKTEMP.match(line)
        if not m:
            out.append(f"{name}:{i+1}: mktemp -d outside a plain VAR=$(mktemp -d \"${{TMPDIR:-/tmp}}/gojo-<name>.XXXXXX\") assignment")
            continue
        found += 1
        var, prefix, rest = m.groups()
        if not EXITS.search(rest):
            out.append(f"{name}:{i+1}: a failed mktemp for {var} does not exit")
        # the check function: non-empty, a directory, not a symlink, this template's basename
        fn = None
        for k, fl in enumerate(lines):
            fm = re.match(r'^(\w+)\(\)\s*\{(.*)$', fl)
            if not fm:
                continue
            body = fm.group(2)
            if not body.rstrip().endswith("}"):  # a multi-line function: up to its closing brace
                for more in lines[k + 1:]:
                    body += "\n" + more
                    if more.strip() == "}":
                        break
            if (f"-n ${{{var}:-}}" in body and f"-d ${var}" in body and f"! -L ${var}" in body
                    and f"${{{var}##*/}} == {prefix}.??????" in body):
                fn = fm.group(1)
                break
        if not fn:
            out.append(f"{name}: no check function for {var} (non-empty, -d, ! -L, basename {prefix}.??????)")
            fn = "<check>"  # nothing can be behind a check that does not exist: the rules below all report
        else:
            after = "\n".join(lines[i + 1:i + 9])
            if not re.search(rf'(?m)^\s*{fn} \|\| \{{ echo "refusing temp dir', after):
                out.append(f"{name}:{i+1}: {fn} is not called right after the mktemp of {var}")
        for j, l in enumerate(lines):
            if l.lstrip().startswith("#"):
                continue
            if re.match(rf'^\s*{var}="?\$\((cd "\${var}"|realpath "\${var}"|dirname "\${var}")', l) and "exit 1" not in l:
                out.append(f"{name}:{j+1}: re-resolving {var} does not exit on failure")
            for rm in re.finditer(rf'rm -rf "\${var}"', l):
                head = l[:rm.start()]
                if not (head.endswith(f"{fn} && ") or head.endswith(f"{fn}; then ")):
                    out.append(f"{name}:{j+1}: rm -rf \"${var}\" not behind {fn}")
            if re.search(rf'pgrep -f (-- )?"\${var}', l):
                if f'"${var}/"' not in l and f'"${var}/' not in l:
                    out.append(f"{name}:{j+1}: pgrep on \"${var}\" must match \"${var}/\" only")
                if re.search(rf'pgrep -f (-- )?"\${var}/?"', l) and f"{fn} || return 0" not in l:
                    out.append(f"{name}:{j+1}: a reaper on \"${var}/\" without {fn} || return 0")
    return found, out

if sys.argv[1] == "--selftest":
    bad = '''R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-x.XXXXXX")
R=$(cd "$R" && pwd -P)
trap 'rm -rf "$R"' EXIT
reap() { for p in $(pgrep -f -- "$R"); do kill $p; done; }
'''
    good = '''R=$(mktemp -d "${TMPDIR:-/tmp}/gojo-x.XXXXXX") || { echo "mktemp failed" >&2; exit 1; }
r_ok() { [[ -n ${R:-} && -d $R && ! -L $R && ${R##*/} == gojo-x.?????? ]]; }
r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
R=$(cd "$R" && pwd -P) && r_ok || { echo "refusing temp dir '${R:-}'" >&2; exit 1; }
trap '{ r_ok && rm -rf "$R"; }' EXIT
reap() { r_ok || return 0; for p in $(pgrep -f -- "$R/"); do kill $p; done; }
'''
    nb, pb = problems("bad", bad)
    ng, pg = problems("good", good)
    print(len(pb), len(pg))
    sys.exit(0 if nb == 1 and ng == 1 and len(pb) >= 6 and not pg else 1)

total, files, allp = 0, 0, []
for f in sys.argv[1:]:
    n, p = problems(Path(f).name, Path(f).read_text())
    total += n
    files += 1 if n else 0
    allp += p
print(f"{files} {total}")
for p in allp:
    print(p)
PY
)
SELF=$(python3 -I -c "$CHECK" --selftest 2>&1); rc=$?
[[ $rc == 0 ]] && ok "the checker flags an unguarded mktemp, an unchecked re-resolve, a bare rm -rf and a pattern reaper, and passes a guarded one ($SELF)" \
  || bad "checker self-test ($SELF)"
# every shell file of tests/ but this one (its checker's own text names mktemp -d)
FILES=(); for f in "$SOURCE"/tests/*.sh; do [[ $(basename "$f") == temp-guard.test.sh ]] || FILES+=("$f"); done
OUT=$(python3 -I -c "$CHECK" "${FILES[@]}" 2>&1); rc=$?
read -r files total <<< "$(printf '%s\n' "$OUT" | head -1)"
PROBLEMS=$(printf '%s\n' "$OUT" | tail -n +2)
[[ $rc == 0 && ${files:-0} -ge 60 && ${total:-0} -ge 60 ]] && ok "found the mktemp -d temp directories of tests/*.sh ($total in $files files)" \
  || bad "scan of tests/*.sh (rc=$rc, files=${files:-?}, mktemp=${total:-?}): $(printf '%s' "$OUT" | head -3)"
if [[ -z $PROBLEMS ]]; then
  ok 'every mktemp -d temp directory exits on failure, is checked before use, and is deleted or used as a pgrep pattern only behind its check'
else
  bad 'unguarded temp directories:'; printf '  %s\n' "$PROBLEMS" >&2
fi
echo "temp-guard: $pass passed, $failed failed"
[[ $failed == 0 ]]
