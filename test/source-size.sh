#!/bin/bash
# test/source-size.sh: fails when a source file of packages/*/src is over 600 lines, or a top-level function in it
# is over 300 lines.
#
# Usage: bash test/source-size.sh [ROOT]. ROOT is the repo root. With ROOT, the script checks ROOT only. Without
# ROOT, it first checks the cases of the check with fixture files in temporary roots, then checks the checkout.
# The files are the *.ts and *.tsx files under ROOT/packages/*/src/, except *.test.ts and *.test.tsx. A top-level
# function starts on a line at column 0 that declares a function, or a const bound to an arrow or a function
# expression. It ends at the next line that starts with "}", and its count includes both lines. A declaration
# whose first line ends with ";", such as an overload signature, is not a function.
#
# ROOT/test/source-size.allow lists each file and function that is still over its limit, with a ceiling:
# "<ceiling> <path>" or "<ceiling> <path>:<function>", sorted by path. An entry passes while its count is at most
# its ceiling. An entry at or under the limit, or with no such file or function, fails: remove it from the list.
# Exit 0 when all pass, else exit 1 with one line for each failure. See docs/ci.md.
set -u

FILE_LIMIT=600
FUNCTION_LIMIT=300

# sizes ROOT prints "<lines> <path>" for each file and "<lines> <path>:<function>" for each top-level function.
sizes() {
  [ -d "$1/packages" ] || return 0
  cd "$1" || return 1
  local files=()
  mapfile -d '' files < <(find packages -path 'packages/*/src/*' -type f \( -name '*.ts' -o -name '*.tsx' \) \
    ! -name '*.test.ts' ! -name '*.test.tsx' -print0 | sort -z)
  [ "${#files[@]}" -gt 0 ] || return 0
  wc -l "${files[@]}" | awk '$2 != "total" { print $1, $2 }'
  awk '
    FNR == 1 { name = "" }
    /^(export )?(default )?(async )?function[ *]/ ||
    /^(export )?const [A-Za-z0-9_$]+(: [^=]+)? = (async )?(function[ *(]|\(.*=>|\($|[A-Za-z0-9_$]+ =>|<)/ {
      if (name != "") print FNR - start, FILENAME ":" name
      line = $0
      sub(/^(export )?(default )?(async )?(function[ *]*|const )/, "", line)
      name = match(line, /^[A-Za-z0-9_$]+/) ? substr(line, 1, RLENGTH) : "default"
      start = FNR
      if ($0 ~ /;[ \t]*$/) name = ""
      next
    }
    /^}/ && name != "" { print FNR - start + 1, FILENAME ":" name; name = "" }
  ' "${files[@]}"
}

# check ROOT prints one line for each failure of ROOT, and returns 1 when one failed.
check() {
  local root=$1 allow=$1/test/source-size.allow
  [ -f "$allow" ] || allow=/dev/null
  awk -v file_limit="$FILE_LIMIT" -v function_limit="$FUNCTION_LIMIT" -v allow_name="test/source-size.allow" '
    FILENAME == ARGV[1] {
      if ($0 ~ /^[ \t]*(#|$)/) next
      if (NF != 2 || $1 !~ /^[1-9][0-9]*$/) { print allow_name ":" FNR ": not \"<ceiling> <path>[:<function>]\": " $0; bad = 1; next }
      ceiling[$2] = $1; order[++n] = $2; next
    }
    {
      key = $2; lines = $1; seen[key] = 1
      limit = key ~ /:/ ? function_limit : file_limit
      if (key in ceiling) {
        if (lines <= limit) { print key ": " lines " lines, limit " limit ": remove it from the list"; bad = 1 }
        else if (lines > ceiling[key]) { print key ": " lines " lines, limit " ceiling[key]; bad = 1 }
      } else if (lines > limit) { print key ": " lines " lines, limit " limit; bad = 1 }
    }
    END {
      for (i = 1; i <= n; i++) if (!(order[i] in seen)) { print order[i] ": not found: remove it from the list"; bad = 1 }
      exit bad
    }
  ' "$allow" <(sizes "$root")
}

if [ $# -gt 0 ]; then
  check "$1"
  exit
fi

cd "$(dirname "$0")/.."
fails=0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# lines N BODY prints N lines: BODY on each, for the body of a function or a file.
lines() { local i; for ((i = 0; i < $1; i++)); do echo "$2"; done; }
# fn NAME N prints a top-level function of N lines.
fn() { echo "export function $1() {"; lines $(($2 - 2)) "  x();"; echo "}"; }

# case_ NAME ALLOW WANT_EXIT WANT_OUTPUT: sets up the root $tmp/root from the files that the caller wrote to
# $tmp/files, with ALLOW as its allowlist, and checks the exit code and the output of the check.
case_() {
  rm -rf "$tmp/root"; mkdir -p "$tmp/root/test"
  cp -r "$tmp/files/." "$tmp/root/"; rm -rf "$tmp/files"; mkdir -p "$tmp/files"
  printf '%s' "$2" >"$tmp/root/test/source-size.allow"
  local out rc
  out=$(bash test/source-size.sh "$tmp/root"); rc=$?
  if [ "$rc" = "$3" ] && [ "$out" = "$4" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $rc, output:"; printf '%s\n' "$out" | sed 's/^/     /'; fails=$((fails + 1)); fi
}
# put PATH: writes stdin to $tmp/files/PATH.
put() { mkdir -p "$(dirname "$tmp/files/$1")"; cat >"$tmp/files/$1"; }
mkdir -p "$tmp/files"
src=packages/a/src

lines 600 "x();" | put $src/big.ts
case_ "a file not listed, at most 600 lines: pass" "" 0 ""
lines 601 "x();" | put $src/big.ts
case_ "a file not listed, over 600 lines: fail, limit 600" "" 1 "$src/big.ts: 601 lines, limit 600"
fn f 300 | put $src/f.ts
case_ "a function not listed, at most 300 lines: pass" "" 0 ""
fn f 301 | put $src/f.ts
case_ "a function not listed, over 300 lines: fail, limit 300" "" 1 "$src/f.ts:f: 301 lines, limit 300"
{ fn f 301; lines 400 "x();"; } | put $src/both.ts
case_ "a listed file and a listed function, at most their ceilings: pass" \
  "702 $src/both.ts"$'\n'"301 $src/both.ts:f"$'\n' 0 ""
{ fn f 302; lines 400 "x();"; } | put $src/both.ts
case_ "a listed file and a listed function, over their ceilings: fail, limit the ceiling" \
  "650 $src/both.ts"$'\n'"301 $src/both.ts:f"$'\n' 1 "$src/both.ts: 702 lines, limit 650"$'\n'"$src/both.ts:f: 302 lines, limit 301"
lines 600 "x();" | put $src/big.ts
fn f 300 | put $src/f.ts
case_ "listed entries at the limit: fail, remove it from the list" \
  "700 $src/big.ts"$'\n'"400 $src/f.ts:f"$'\n' 1 \
  "$src/big.ts: 600 lines, limit 600: remove it from the list"$'\n'"$src/f.ts:f: 300 lines, limit 300: remove it from the list"
fn f 10 | put $src/f.ts
case_ "list entries with no such file or function: fail" \
  "700 $src/gone.ts"$'\n'"400 $src/f.ts:g"$'\n' 1 \
  "$src/gone.ts: not found: remove it from the list"$'\n'"$src/f.ts:g: not found: remove it from the list"
case_ "a bad list line: fail" "x $src/f.ts"$'\n' 1 "test/source-size.allow:1: not \"<ceiling> <path>[:<function>]\": x $src/f.ts"
lines 700 "x();" | put $src/big.test.ts
lines 700 "x();" | put $src/big.test.tsx
fn f 400 | put $src/f.test.ts
case_ "test files of any size: skipped" "" 0 ""
lines 700 "x();" | put packages/a/test/big.ts
lines 700 "x();" | put scripts/big.ts
lines 700 "x();" | put $src/big.js
case_ "files outside packages/*/src/, and files that are not .ts or .tsx: skipped" "" 0 ""
lines 601 "x();" | put $src/deep/dir/big.tsx
case_ "a .tsx file in a subdirectory of src: checked" "" 1 "$src/deep/dir/big.tsx: 601 lines, limit 600"

# The kinds of top-level declarations, each of 301 lines.
for decl in "function f() {" "export function f() {" "export default function f() {" "async function f() {" \
  "export async function f() {" "function* f() {" "export const f = () => {" "const f = async (a: number) => {" \
  "export const f: Handler = (req) => {" "export const f = function () {" "export const f = async function () {" \
  "export const f = (" "export const f = <T>(a: T) => {" "const f = a => {"; do
  { echo "$decl"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
  case_ "\"$decl\" starts a function" "" 1 "$src/f.ts:f: 301 lines, limit 300"
done
{ echo "export default function () {"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
case_ "an anonymous default function has the name default" "" 1 "$src/f.ts:default: 301 lines, limit 300"

# Lines that do not start a function: a const of a value, an indented function, a one-line declaration.
{ echo "export const f = {"; lines 299 "  x: 1,"; echo "};"; } | put $src/f.ts
case_ "a const bound to an object is not a function" "" 0 ""
{ echo "export class C {"; echo "  m() {"; lines 299 "    x();"; echo "  }"; echo "}"; } | put $src/f.ts
case_ "an indented method is not a top-level function" "" 0 ""
{ echo "export const f = (a: number) => a + 1;"; echo "function g() {"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
case_ "a one-line declaration ends on its line" "" 1 "$src/f.ts:g: 301 lines, limit 300"
{ echo "export function f(a: string): void;"; echo "export function f(a: unknown) {"; lines 299 "  x();"; echo "}"; } \
  | put $src/f.ts
case_ "an overload signature ends on its line" "" 1 "$src/f.ts:f: 301 lines, limit 300"
{ echo "export function f(a: string): void;"; echo "export function f(a: unknown) {"; lines 299 "  x();"; echo "}"; } \
  | put $src/f.ts
case_ "a listed function with an overload signature, at its ceiling: pass" "301 $src/f.ts:f"$'\n' 0 ""

echo "=== the checkout"
if check .; then echo "ok   the checkout"; else fails=$((fails + 1)); fi
[ "$fails" = 0 ]
