#!/bin/bash
# test/source-size.sh: fails when a source file of packages/*/src is over 600 lines, or a top-level function in it
# is over 300 lines.
#
# Usage: bash test/source-size.sh [ROOT]. ROOT is the repo root. With ROOT, the script runs scripts/size-lint ROOT,
# which holds the check, its limits and the format of test/source-size.allow. Without ROOT, it first checks the cases
# of the check and of the hooks of scripts/size-lint with fixture files in temporary roots, then checks the checkout.
# Exit 0 when all pass, else exit 1. See docs/ci.md.
set -u

if [ $# -gt 0 ]; then
  exec "$(dirname "$0")/../scripts/size-lint" "$1"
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
# The fix-it text at the end of each line of a file or a function over its limit.
fix="move the new code to its own module next to it, with a narrow deps type (the method of WT-1127), and import it"

lines 600 "x();" | put $src/big.ts
case_ "a file not listed, at most 600 lines: pass" "" 0 ""
lines 601 "x();" | put $src/big.ts
case_ "a file not listed, over 600 lines: fail, limit 600" "" 1 "$src/big.ts: 601 lines, limit 600: $fix"
fn f 300 | put $src/f.ts
case_ "a function not listed, at most 300 lines: pass" "" 0 ""
fn f 301 | put $src/f.ts
case_ "a function not listed, over 300 lines: fail, limit 300" "" 1 "$src/f.ts:f: 301 lines, limit 300: $fix"
{ fn f 301; lines 400 "x();"; } | put $src/both.ts
case_ "a listed file and a listed function, at most their ceilings: pass" \
  "702 $src/both.ts"$'\n'"301 $src/both.ts:f"$'\n' 0 ""
{ fn f 302; lines 400 "x();"; } | put $src/both.ts
case_ "a listed file and a listed function, over their ceilings: fail, limit the ceiling" \
  "650 $src/both.ts"$'\n'"301 $src/both.ts:f"$'\n' 1 "$src/both.ts: 702 lines, limit 650: $fix"$'\n'"$src/both.ts:f: 302 lines, limit 301: $fix"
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
case_ "a .tsx file in a subdirectory of src: checked" "" 1 "$src/deep/dir/big.tsx: 601 lines, limit 600: $fix"
out=$(bash test/source-size.sh "$tmp/nope"); rc=$?
if [ "$rc" = 1 ] && [ "$out" = "$tmp/nope: no such directory" ]; then echo "ok   a root that is not a directory: fail"
else echo "FAIL a root that is not a directory: fail: exit $rc, output: $out"; fails=$((fails + 1)); fi
case_ "a root without packages/: pass" "" 0 ""

# The kinds of top-level declarations, each of 301 lines.
for decl in "function f() {" "export function f() {" "export default function f() {" "async function f() {" \
  "export async function f() {" "function* f() {" "export const f = () => {" "const f = async (a: number) => {" \
  "export const f: Handler = (req) => {" "export const f = function () {" "export const f = async function () {" \
  "export const f = (" "export const f = <T>(a: T) => {" "const f = a => {"; do
  { echo "$decl"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
  case_ "\"$decl\" starts a function" "" 1 "$src/f.ts:f: 301 lines, limit 300: $fix"
done
# A closing line of the parameters does not end the function: it ends at a "}" alone, with an optional ";" or ")".
for close in "}: {" "}: Deps) {"; do
  { echo "export function f({"; echo "  a,"; echo "$close"; lines 297 "  x();"; echo "}"; } | put $src/f.ts
  case_ "a function with destructured parameters on many lines ends at its last }, not at \"$close\"" "" 1 \
    "$src/f.ts:f: 301 lines, limit 300: $fix"
done
for end in "};" "});" "})"; do
  { echo "export const f = () => {"; lines 299 "  x();"; echo "$end"; echo "x();"; } | put $src/f.ts
  case_ "\"$end\" ends a function" "" 1 "$src/f.ts:f: 301 lines, limit 300: $fix"
done
# An arrow with an expression body has no "}": it ends at the next top-level declaration, not at the "} as const;" of an
# object after it.
{ echo "const f = (a: number) =>"; echo "  a + 1;"; echo "export const T = {"; lines 299 "  a: 1,"; echo "} as const;"
  echo "export function g() {"; echo "}"; } | put $src/f.ts
case_ "an arrow with an expression body ends at the next top-level declaration, not at the } as const of an object after it" \
  "" 0 ""
{ echo "export default function () {"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
case_ "an anonymous default function has the name default" "" 1 "$src/f.ts:default: 301 lines, limit 300: $fix"

# Lines that do not start a function: a const of a value, an indented function, a one-line declaration.
{ echo "export const f = {"; lines 299 "  x: 1,"; echo "};"; } | put $src/f.ts
case_ "a const bound to an object is not a function" "" 0 ""
{ echo "export class C {"; echo "  m() {"; lines 299 "    x();"; echo "  }"; echo "}"; } | put $src/f.ts
case_ "an indented method is not a top-level function" "" 0 ""
{ echo "export const f = (a: number) => a + 1;"; echo "function g() {"; lines 299 "  x();"; echo "}"; } | put $src/f.ts
case_ "a one-line declaration ends on its line" "" 1 "$src/f.ts:g: 301 lines, limit 300: $fix"
{ echo "export function f(a: string): void;"; echo "export function f(a: unknown) {"; lines 299 "  x();"; echo "}"; } \
  | put $src/f.ts
case_ "an overload signature ends on its line" "" 1 "$src/f.ts:f: 301 lines, limit 300: $fix"
{ echo "export function f(a: string): void;"; echo "export function f(a: unknown) {"; lines 299 "  x();"; echo "}"; } \
  | put $src/f.ts
case_ "a listed function with an overload signature, at its ceiling: pass" "301 $src/f.ts:f"$'\n' 0 ""

# hook_ NAME MODE JSON WANT_EXIT WANT_STDERR [WANT_STDOUT]: runs scripts/size-lint MODE with JSON on stdin and the
# variables of the array hook_env, and checks its exit code, its stderr and its stdout (default empty).
hook_env=()
hook_() {
  local err out rc
  env "${hook_env[@]}" scripts/size-lint "$2" <<<"$3" >"$tmp/stdout" 2>"$tmp/stderr"; rc=$?
  err=$(cat "$tmp/stderr"); out=$(cat "$tmp/stdout")
  if [ "$rc" = "$4" ] && [ "$err" = "$5" ] && [ "$out" = "${6:-}" ]; then echo "ok   $1"
  else
    echo "FAIL $1: exit $rc, stderr:"; printf '%s\n' "$err" | sed 's/^/     /'
    echo "     stdout:"; printf '%s\n' "$out" | sed 's/^/     /'; fails=$((fails + 1))
  fi
}
# write PATH TEXT and edit PATH OLD NEW print the JSON of a Write and of an Edit.
write() { jq -n --arg p "$1" --arg t "$2" '{tool_name: "Write", tool_input: {file_path: $p, content: $t}}'; }
edit() { jq -n --arg p "$1" --arg o "$2" --arg n "$3" '{tool_name: "Edit", tool_input: {file_path: $p, old_string: $o, new_string: $n}}'; }
refused() { printf 'size-lint: the write takes %s past its limit.\n%s' "$1" "$2"; }

# The PreToolUse hook, on the root $h with a listed file and a listed function.
h=$tmp/h; mkdir -p "$h/test" "$h/$src"
printf '700 %s\n310 %s\n' "$src/listed.ts" "$src/listed.ts:f" >"$h/test/source-size.allow"
{ fn f 305; lines 345 "x();"; } >"$h/$src/listed.ts"
{ lines 650 "x();"; } >"$h/$src/over.ts"
hook_ "hook: a Write of a new file of 600 lines: pass" --hook "$(write "$h/$src/new.ts" "$(lines 600 "x();")"$'\n')" 0 ""
hook_ "hook: a Write of a new file of 601 lines: refused, limit 600" --hook "$(write "$h/$src/new.ts" "$(lines 601 "x();")"$'\n')" 2 \
  "$(refused "$src/new.ts" "$src/new.ts: 601 lines, limit 600: $fix")"
hook_ "hook: an Edit that grows a listed file within its ceiling: pass" --hook \
  "$(edit "$h/$src/listed.ts" "$(printf 'x();\nx();')" "$(printf 'x();\nx();\nx();')")" 0 ""
hook_ "hook: an Edit that grows a listed function to its ceiling: pass" --hook \
  "$(edit "$h/$src/listed.ts" "  x();" "$(lines 6 "  x();")")" 0 ""
hook_ "hook: an Edit that grows a listed function past its ceiling: refused, limit the ceiling" --hook \
  "$(edit "$h/$src/listed.ts" "  x();" "$(lines 7 "  x();")")" 2 \
  "$(refused "$src/listed.ts" "$src/listed.ts:f: 311 lines, limit 310: $fix")"
# Each of the two edits adds 3 lines to f: 305 + 6 = 311.
jq '.tool_name = "MultiEdit" | .tool_input.edits = [{old_string: "  x();", new_string: "  x();\n  x();\n  x();\n  x();"},
  {old_string: "  x();\n}", new_string: "  x();\n  x();\n  x();\n  x();\n}"}]' <<<"$(edit "$h/$src/listed.ts" a b)" >"$tmp/multi.json"
hook_ "hook: a MultiEdit applies each edit: refused" --hook "$(cat "$tmp/multi.json")" 2 \
  "$(refused "$src/listed.ts" "$src/listed.ts:f: 311 lines, limit 310: $fix")"
{ echo "// é — ü"; fn f 305; } >"$h/$src/wide.ts"
hook_ "hook: an Edit after characters of more than one byte applies at its text" --hook \
  "$(edit "$h/$src/wide.ts" "export function f() {" "$(printf 'export function f() {\n  x();')")" 2 \
  "$(refused "$src/wide.ts" "$src/wide.ts:f: 306 lines, limit 300: $fix")"
hook_ "hook: an Edit that does not grow a file already over its limit: pass" --hook \
  "$(edit "$h/$src/over.ts" "$(printf 'x();\nx();')" "x();")" 0 ""
hook_ "hook: an Edit with an empty old text that creates a file of 601 lines: refused, limit 600" --hook \
  "$(edit "$h/$src/created.ts" "" "$(lines 601 "x();")"$'\n')" 2 \
  "$(refused "$src/created.ts" "$src/created.ts: 601 lines, limit 600: $fix")"
printf '\n  \n' >"$h/$src/blank.ts"
hook_ "hook: an Edit with an empty old text on an existing file of only whitespace that writes 601 lines: refused, limit 600" --hook \
  "$(edit "$h/$src/blank.ts" "" "$(lines 601 "x();")"$'\n')" 2 \
  "$(refused "$src/blank.ts" "$src/blank.ts: 601 lines, limit 600: $fix")"
hook_ "hook: an Edit that keeps the size of a file already over its limit: pass" --hook \
  "$(edit "$h/$src/over.ts" "x();" "y();")" 0 ""
hook_ "hook: an Edit whose old text is not in the file: pass, the tool fails on it" --hook \
  "$(edit "$h/$src/listed.ts" "nowhere" "$(lines 400 "x();")")" 0 ""
# An Edit of more than 128 KiB, the limit of one argument: 300 lines of 500 characters.
lines 300 "  x($(printf '%0500d' 0));" >"$tmp/big-edit"
jq -n --arg p "$h/$src/listed.ts" --rawfile n "$tmp/big-edit" \
  '{tool_name: "Edit", tool_input: {file_path: $p, old_string: "  x();\n}", new_string: ($n + "}")}}' >"$tmp/big-edit.json"
hook_ "hook: an Edit of more than 128 KiB that grows a function past its ceiling: refused" --hook \
  "$(cat "$tmp/big-edit.json")" 2 \
  "$(refused "$src/listed.ts" "$src/listed.ts: 949 lines, limit 700: $fix"$'\n'"$src/listed.ts:f: 604 lines, limit 310: $fix")"
hook_ "hook: an Edit that jq cannot apply: pass, not checked" --hook \
  "$(jq '.tool_input.old_string = 1' <<<"$(edit "$h/$src/listed.ts" a b)")" 0 "" \
  '{"systemMessage":"size-lint: cannot apply the edit of packages/a/src/listed.ts, not checked"}'
# A PATH with bash and cat, and no jq.
mkdir -p "$tmp/nojq"; ln -s "$(command -v bash)" "$(command -v cat)" "$tmp/nojq/"
hook_env=(PATH="$tmp/nojq")
hook_ "hook: no jq: pass, not checked" --hook "$(write "$h/$src/new.ts" "$(lines 700 "x();")")" 0 "" \
  '{"systemMessage": "size-lint: jq missing, not checked"}'
hook_env=()
hook_ "hook: a test file of any size: pass" --hook "$(write "$h/$src/big.test.ts" "$(lines 700 "x();")")" 0 ""
hook_ "hook: a file outside packages/*/src/: pass" --hook "$(write "$h/scripts/big.ts" "$(lines 700 "x();")")" 0 ""
mkdir -p "$h/.worktrees/w/test"; printf '700 %s\n' "$src/big.ts" >"$h/.worktrees/w/test/source-size.allow"
hook_ "hook: a file of a worktree uses the allowlist of the worktree" --hook \
  "$(write "$h/.worktrees/w/$src/big.ts" "$(lines 650 "x();")")" 0 ""
hook_ "hook: a Read: pass" --hook '{"tool_name": "Read", "tool_input": {"file_path": "x"}}' 0 ""

# The Stop hook reads git status: a repo of the test, with its own git config, and no project dir of the session
# that runs the test.
unset CLAUDE_PROJECT_DIR
g=$tmp/g; mkdir -p "$g/test" "$g/$src"
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config -f "$GIT_CONFIG_GLOBAL" user.name test; git config -f "$GIT_CONFIG_GLOBAL" user.email test@example.com
lines 601 "x();" >"$g/$src/old.ts"; : >"$g/test/source-size.allow"
git -C "$g" init -q && git -C "$g" add -A && git -C "$g" commit -qm init
stop() { jq -n --arg c "$1" --argjson a "${2:-false}" '{cwd: $c, stop_hook_active: $a}'; }
# A small untracked file makes git status not empty, so the hook filters the failures by the files of git status.
echo note >"$g/note.txt"
hook_ "stop: a failure only in a file that git status does not show: pass" --stop "$(stop "$g")" 0 ""
rm "$g/note.txt"
lines 610 "x();" >"$g/$src/new.ts"
hook_ "stop: a new file over its limit: blocked, with the failure line" --stop "$(stop "$g/$src")" 2 \
  "$(printf 'size-lint: the changed files fail the size check of test/source-size.sh. Fix them before you stop.\n%s' \
    "$src/new.ts: 610 lines, limit 600: $fix")"
hook_ "stop: a second stop in a row: pass" --stop "$(stop "$g" true)" 0 ""
hook_env=(CLAUDE_PROJECT_DIR="$g")
hook_ "stop: a cwd outside a repo: checks the repo of CLAUDE_PROJECT_DIR, blocked" --stop "$(stop "$tmp")" 2 \
  "$(printf 'size-lint: the changed files fail the size check of test/source-size.sh. Fix them before you stop.\n%s' \
    "$src/new.ts: 610 lines, limit 600: $fix")"
# A cwd in another repo, with a changed file over its limit: the hook checks both repos.
o=$tmp/o; mkdir -p "$o/$src"; git -C "$o" init -q; lines 620 "x();" >"$o/$src/other.ts"
hook_ "stop: a cwd in another repo: checks the repo of CLAUDE_PROJECT_DIR too, blocked" --stop "$(stop "$o")" 2 \
  "$(printf 'size-lint: the changed files fail the size check of test/source-size.sh. Fix them before you stop.\n%s\n%s' \
    "$o/$src/other.ts: 620 lines, limit 600: $fix" "$g/$src/new.ts: 610 lines, limit 600: $fix")"
hook_env=()
echo "x();" >>"$g/$src/old.ts"; rm "$g/$src/new.ts"
hook_ "stop: a changed file over its limit: blocked" --stop "$(stop "$g")" 2 \
  "$(printf 'size-lint: the changed files fail the size check of test/source-size.sh. Fix them before you stop.\n%s' \
    "$src/old.ts: 602 lines, limit 600: $fix")"
# A change of the allowlist alone can fail an entry of a file that did not change.
printf '602 %s\n' "$src/old.ts" >"$g/test/source-size.allow"; git -C "$g" add -A && git -C "$g" commit -qm list
blocked() { printf 'size-lint: the changed files fail the size check of test/source-size.sh. Fix them before you stop.\n%s' "$1"; }
printf '601 %s\n' "$src/old.ts" >"$g/test/source-size.allow"
hook_ "stop: the allowlist alone lowers a ceiling under the count of an unchanged file: blocked" --stop "$(stop "$g")" 2 \
  "$(blocked "$src/old.ts: 602 lines, limit 601: $fix")"
printf '602 %s\n700 %s\n' "$src/old.ts" "$src/zgone.ts" >"$g/test/source-size.allow"
hook_ "stop: the allowlist alone gets an entry for a missing file: blocked" --stop "$(stop "$g")" 2 \
  "$(blocked "$src/zgone.ts: not found: remove it from the list")"
printf '602 %s\nx %s\n' "$src/old.ts" "$src/f.ts" >"$g/test/source-size.allow"
hook_ "stop: a bad line in the changed allowlist: blocked" --stop "$(stop "$g")" 2 \
  "$(blocked "test/source-size.allow:2: not \"<ceiling> <path>[:<function>]\": x $src/f.ts")"
git -C "$g" checkout -q -- test/source-size.allow

echo "=== the checkout"
if scripts/size-lint .; then echo "ok   the checkout"; else fails=$((fails + 1)); fi
[ "$fails" = 0 ]
