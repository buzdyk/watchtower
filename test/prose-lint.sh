#!/bin/bash
# Checks scripts/prose-lint: the comment text of code files in file mode, in hook mode and in
# --github mode, and the rules for history and for an issue key at the start of a comment.
set -u
cd "$(dirname "$0")/.."
command -v jq >/dev/null || { echo "test/prose-lint.sh: jq is missing: install jq" >&2; exit 1; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export TMPDIR="$tmp/state"
mkdir -p "$TMPDIR"
fails=0

# Git config of the test only: no user config, no global hooks, no commit signing.
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config -f "$GIT_CONFIG_GLOBAL" user.name test
git config -f "$GIT_CONFIG_GLOBAL" user.email test@example.com

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# lint FILE... prints the hits as "line: label", one for each line, without the file name.
lint() { scripts/prose-lint "$@" | sed -E 's/^[^:]+:([0-9]+): ([^:]+): .*/\1: \2/'; }

# hook TOOL PATH TEXT prints the reason of the refusal, or nothing.
hook() {
  local input
  if [ "$1" = Write ]; then
    input=$(jq -n --arg p "$2" --arg t "$3" '{tool_name: "Write", session_id: "s", tool_input: {file_path: $p, content: $t}}')
  else
    input=$(jq -n --arg p "$2" --arg t "$3" '{tool_name: "Edit", session_id: "s", tool_input: {file_path: $p, old_string: "x", new_string: $t}}')
  fi
  rm -rf "$TMPDIR/prose-lint"
  scripts/prose-lint --hook <<<"$input" | jq -r '.hookSpecificOutput.permissionDecisionReason // empty'
}

mkdir -p "$tmp/src" "$tmp/dir/sub" "$tmp/dir/node_modules"

cat >"$tmp/src/comments.ts" <<'EOF'
const a = 1; // a seam here
/* the guard of the run */
/**
 * Leverage the cache.
 */
export function f() {
  return <div>{/* delve into it */}</div>;
}
EOF
check "a .ts file: hits on //, /* */, /** */ and {/* */}, with the line of the source" \
  '[ "$(lint "$tmp/src/comments.ts")" = "$(printf "1: seam\n2: guard\n4: leverage-verb\n7: delve")" ]'

cat >"$tmp/src/code.ts" <<'EOF'
const url = "http://x guard";
const s = 'a seam';
const t = `// the guard ${guard()} // seam`;
const re = /\/\/ guard/g;
guard();
const half = a / b; const seams = 2;
EOF
check "a .ts file: strings, template literals, regex literals and identifiers give no hit" \
  '[ -z "$(lint "$tmp/src/code.ts")" ] && scripts/prose-lint "$tmp/src/code.ts" >/dev/null'

cat >"$tmp/src/regex.ts" <<'EOF'
const re = /https?:\/\//; guard();
const q = /'/; // the guard
const half = a / b; // the seam
EOF
check "a .ts file: a regex literal gives no text, and a division is no regex literal" \
  '[ "$(lint "$tmp/src/regex.ts")" = "$(printf "2: guard\n3: seam")" ]'

cat >"$tmp/src/tags.tsx" <<'EOF'
<p>Hi</p> // previously the api
<b>x</b> {/* used to y */}
EOF
check "a .tsx file: a closing tag is no regex literal" \
  '[ "$(lint "$tmp/src/tags.tsx")" = "$(printf "1: history\n2: history")" ]'

cat >"$tmp/src/key.ts" <<'EOF'
// WT-444: the question takes the issue of the watch.
f(); // NS-9 has no sighting.
// The decision comes from WT-444.
// sha-256 of the body, in lower case: no key.
/**
 * WT-12: the run
 */
EOF
check "a .ts file: an issue key at the start of a comment is a hit, elsewhere not" \
  '[ "$(lint "$tmp/src/key.ts")" = "$(printf "1: issue-key\n2: issue-key\n6: issue-key")" ]'

printf '// UTF-8 bytes\n// ISO-8601 date\n// AB2-3 x\n// WT-12 x\n' >"$tmp/src/keys.ts"
printf '# SHA-256 of the body\n# NS-3 x\n' >"$tmp/src/keys.sh"
check "a code file: only a key of the teams WT and NS is an issue key" \
  '[ "$(lint "$tmp/src/keys.ts" "$tmp/src/keys.sh")" = "$(printf "2: issue-key\n4: issue-key")" ]'
printf 'WT-19 (review answers), WT-20 (Agent SDK tools).\n' >"$tmp/src/refs.md"
check "a .md file: an issue key at the start of a line is no hit" '[ -z "$(lint "$tmp/src/refs.md")" ]'

cat >"$tmp/src/history.ts" <<'EOF'
// previously the api sent the row.
// The runner used to poll.
/* The watch no longer waits. */
// After the refactor, the store is Postgres.
// The api sends the row.
EOF
check "a .ts file: previously, used to, no longer and after the refactor are history" \
  '[ "$(lint "$tmp/src/history.ts")" = "$(printf "1: history\n2: history\n3: history\n4: history")" ]'
printf 'The runner used to poll.\n' >"$tmp/src/history.md"
check "a .md file: history is a hit" '[ "$(lint "$tmp/src/history.md")" = "1: history" ]'

cat >"$tmp/src/log.ts" <<'EOF'
console.log("[runner] the guard no longer waits");
log(`[api] previously a seam`);
EOF
check "a .ts file: a log prefix in a string gives no hit" '[ -z "$(lint "$tmp/src/log.ts")" ]'

cat >"$tmp/src/run.sh" <<'EOF'
#!/bin/bash guard
echo $# ${#x} "a # guard" 'b # seam'
# the guard of the run
x=1  # a seam
y='a
# guard in quotes
'
cat <<'END'
# guard in a here-document
END
EOF
check "a .sh file: hits on the # comments only" '[ "$(lint "$tmp/src/run.sh")" = "$(printf "3: guard\n4: seam")" ]'

printf 'X := a guard\n# the seam of the build\nall:\n\techo "#guard" $$# # no longer\n' >"$tmp/src/Makefile"
check "a Makefile: hits on the # comments only" '[ "$(lint "$tmp/src/Makefile")" = "$(printf "2: seam\n4: history")" ]'
mkdir -p "$tmp/mk"
printf "X := it's here\n# the guard\nall:\n\tcat <<EOF\n# the seam\n" >"$tmp/mk/Makefile"
check "a Makefile: a quote closes at the end of the line, and << starts no here-document" \
  '[ "$(lint "$tmp/mk/Makefile")" = "$(printf "2: guard\n5: seam")" ]'

printf "cat <<<'stop: x'\n# previously x\n" >"$tmp/src/hs-quoted.sh"
check "a .sh file: a quoted here-string starts no here-document" '[ "$(lint "$tmp/src/hs-quoted.sh")" = "2: history" ]'
printf 'cat <<<word\n# previously x\n' >"$tmp/src/hs-word.sh"
check "a .sh file: an unquoted here-string starts no here-document" '[ "$(lint "$tmp/src/hs-word.sh")" = "2: history" ]'
check "test/make.sh: each comment line after the shebang gives text" \
  '[ "$(awk -f scripts/prose-lint.d/comments-sh.awk test/make.sh | grep -c .)" = "$(tail -n +2 test/make.sh | grep -c "^[[:space:]]*#")" ]'
printf "printf \$'it\\\\'s'\n# previously x\n" >"$tmp/src/ansi.sh"
check "a .sh file: a backslash escapes a quote in \$'...'" '[ "$(lint "$tmp/src/ansi.sh")" = "2: history" ]'
printf 'x=$(( 1 << n ))\n# previously x\n' >"$tmp/src/shift.sh"
check "a .sh file: << in \$(( )) starts no here-document" '[ "$(lint "$tmp/src/shift.sh")" = "2: history" ]'
printf '(( x = 1 << n ))\n# previously x\n' >"$tmp/src/shift2.sh"
check "a .sh file: << in (( )) starts no here-document" '[ "$(lint "$tmp/src/shift2.sh")" = "2: history" ]'
printf 'for((i=1<<n;;)); do :; done\nwhile((x<<1)); do :; done\n# previously x\n' >"$tmp/src/shift3.sh"
check "a .sh file: << in for(( )) and while(( )) starts no here-document" '[ "$(lint "$tmp/src/shift3.sh")" = "3: history" ]'
printf '## WT-12 does x\n' >"$tmp/src/hashes.sh"
check "a .sh file: all leading # go, so an issue key after ## is a hit" '[ "$(lint "$tmp/src/hashes.sh")" = "1: issue-key" ]'

printf '#!/usr/bin/env bash\necho "guard"\n# the guard\n' >"$tmp/src/tool"
printf '#!/usr/bin/env python3\n# the guard\n' >"$tmp/src/pytool"
check "a file with a bash shebang and no extension: hits on the # comments only" '[ "$(lint "$tmp/src/tool")" = "3: guard" ]'

printf '# the guard\n' >"$tmp/dir/a.md"
printf '// the guard\n' >"$tmp/dir/sub/b.ts"
printf '# the guard\n' >"$tmp/dir/sub/c.sh"
printf '# the guard\n' >"$tmp/dir/Makefile"
cp "$tmp/src/tool" "$tmp/dir/sub/tool"
cp "$tmp/src/pytool" "$tmp/dir/pytool"
printf '# the guard\n' >"$tmp/dir/d.yml"
printf '// the guard\n' >"$tmp/dir/e.js"
printf '# the guard\n' >"$tmp/dir/node_modules/f.md"
check "a directory: finds the prose files and the code files, and no other files" \
  '[ "$(scripts/prose-lint "$tmp/dir" | cut -d: -f1 | sed "s|^$tmp/dir/||" | sort | tr "\n" " ")" = "Makefile a.md sub/b.ts sub/c.sh sub/tool " ]'

check "file mode: the output format does not change" \
  '[ "$(scripts/prose-lint "$tmp/dir/a.md")" = "$tmp/dir/a.md:1: guard: \"guard\"  -> check, precondition, gate, rejects X, protects Y" ]'
check "file mode: exit 1 on a hit, 0 when clean" \
  '! scripts/prose-lint "$tmp/dir/a.md" >/dev/null && scripts/prose-lint "$tmp/src/code.ts"'
check "file mode: a missing path gives exit 2 and a message" \
  'scripts/prose-lint "$tmp/gone.md" >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ ! -s "$tmp/out" ] && grep -qx "prose-lint: $tmp/gone.md: not readable" "$tmp/err"'
check "file mode: a missing path next to a file with a hit still reports the hit, and gives exit 2" \
  'scripts/prose-lint "$tmp/gone.md" "$tmp/dir/a.md" >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ "$(cut -d: -f1-3 "$tmp/out")" = "$tmp/dir/a.md:1: guard" ] && grep -qx "prose-lint: $tmp/gone.md: not readable" "$tmp/err"'
# A newline or a tab in a path breaks the lines of the output: the path is skipped with a message.
mkdir -p "$tmp/nl/dir"
nl_file="$tmp/nl/a"$'\n'"b.md" tab_file="$tmp/nl/c"$'\t'"d.md" dir_file="$tmp/nl/dir/e"$'\n'"f.md"
for f in "$nl_file" "$tab_file" "$dir_file" "$tmp/nl/dir/g.md"; do printf 'a guard\n' >"$f"; done
nl_msg() { printf 'prose-lint: %s: newline or tab in the name, not linted' "$1"; }
check "file mode: a path with a newline or a tab gives a message, the other files are linted, exit 2" \
  'scripts/prose-lint "$nl_file" "$tab_file" "$tmp/dir/a.md" >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ "$(cut -d: -f1-3 "$tmp/out")" = "$tmp/dir/a.md:1: guard" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$nl_file"; echo; nl_msg "$tab_file")" ]'
check "file mode: a directory with such a file gives a message for it, the other files are linted, exit 2" \
  'scripts/prose-lint "$tmp/nl/dir" >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ "$(cut -d: -f1-3 "$tmp/out")" = "$tmp/nl/dir/g.md:1: guard" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$dir_file")" ]'
check "file mode: only such paths give a message, no output and exit 2" \
  'scripts/prose-lint "$nl_file" "$tab_file" >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ ! -s "$tmp/out" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$nl_file"; echo; nl_msg "$tab_file")" ]'
check "--github: such a path gives a message and no warning, the other hits and the notice are printed, exit 2" \
  'out=$(scripts/prose-lint --github "$nl_file" "$tmp/dir/a.md" 2>"$tmp/err"); [ $? = 2 ] && [ "$out" = "$(printf "::warning file=%s,line=1::guard: check, precondition, gate, rejects X, protects Y\n::notice::prose-lint: 1 hit" "$tmp/dir/a.md")" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$nl_file")" ]'
check "--github: only such paths give a message, no output and exit 2" \
  'out=$(scripts/prose-lint --github "$tab_file" 2>"$tmp/err"); [ $? = 2 ] && [ -z "$out" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$tab_file")" ]'
yml_file="$tmp/nl/h"$'\n'"i.yml"
printf 'a guard\n' >"$yml_file"
check "--github: a file that is not prose or code, with a newline in the name, is skipped with no message, exit 1" \
  'out=$(scripts/prose-lint --github "$yml_file" "$tmp/dir/a.md" 2>"$tmp/err"); [ $? = 1 ] && [ "$out" = "$(printf "::warning file=%s,line=1::guard: check, precondition, gate, rejects X, protects Y\n::notice::prose-lint: 1 hit" "$tmp/dir/a.md")" ] && [ ! -s "$tmp/err" ]'

check "file mode: \"--\" ends the options, and the paths after it are linted" \
  'out=$(scripts/prose-lint -- "$tmp/dir/a.md" 2>"$tmp/err"); [ $? = 1 ] && [ ! -s "$tmp/err" ] && [ "$(cut -d: -f1-3 <<<"$out")" = "$tmp/dir/a.md:1: guard" ]'
check "file mode: \"--\" and no path prints the usage and exits 2" \
  'scripts/prose-lint -- >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -q "Usage:" "$tmp/err"'
check "file mode: a file of another type, given by name, is linted whole" '[ "$(lint "$tmp/dir/d.yml")" = "1: guard" ]'

check "hook: a Write of a .ts file checks the comments, with the line of the new text" \
  '[ "$(hook Write /x/a.ts "$(printf "const a = \"guard\";\n// a seam")" | sed -n 2p)" = "  L2: \"seam\" (seam: boundary, interface, join, handoff, cut point)" ]'
check "hook: an Edit of a .ts file checks the comments of the new text" \
  'hook Edit /x/a.ts "$(printf "guard();\n\n// WT-1: the guard")" | grep -q "^  L3: \"guard\" .* · \"WT-1\" (issue-key"'
check "hook: a Write of a .ts file with no comment hit is not refused" \
  '[ -z "$(hook Write /x/a.ts "const guard = 1; // the check")" ]'
check "hook: a Write of a .sh file checks the comments" 'hook Write /x/a.sh "$(printf "echo guard\n# the guard")" | grep -q "^  L2: \"guard\""'
check "hook: a Write of a Makefile checks the comments" 'hook Write /x/Makefile "# the guard" | grep -q "^  L1: \"guard\""'
check "hook: a Write of a shell script with no extension checks the comments" \
  'hook Write /x/tool "$(printf "#!/bin/sh\necho guard\n# the guard")" | grep -q "^  L3: \"guard\""'
check "hook: a Write of a .md file still checks the whole text" 'hook Write /x/a.md "a guard" | grep -q "^  L1: \"guard\""'
check "hook: a Write of a .yml file is not checked" '[ -z "$(hook Write /x/a.yml "# the guard")" ]'

# edit PATH OLD NEW [OLD NEW]... prints the reason of the refusal of an Edit (one pair) or a
# MultiEdit (more pairs) of the file PATH on disk, or nothing.
edit() {
  local path=$1 input
  shift
  input=$(jq -n --arg p "$path" '$ARGS.positional | [range(0; length; 2) as $i | {old_string: .[$i], new_string: .[$i + 1]}]
    | if length == 1 then {tool_name: "Edit", session_id: "s", tool_input: (.[0] + {file_path: $p})}
      else {tool_name: "MultiEdit", session_id: "s", tool_input: {file_path: $p, edits: .}} end' --args "$@")
  rm -rf "$TMPDIR/prose-lint"
  scripts/prose-lint --hook <<<"$input" | jq -r '.hookSpecificOutput.permissionDecisionReason // empty'
}
mkdir -p "$tmp/edit"
printf 'cat <<EOF\nline one\nEOF\n' >"$tmp/edit/heredoc.sh"
printf 'const s = `\n  a\n`;\n' >"$tmp/edit/template.ts"
printf '// a seam\nconst a = 1;\n/**\n * The cache.\n */\n' >"$tmp/edit/block.ts"
printf '// a seam\n// one\n// two\n// three\n' >"$tmp/edit/all.ts"
check "hook: an Edit in a here-document of the file is not refused" \
  '[ -z "$(edit "$tmp/edit/heredoc.sh" "line one" "# the guard of the run")" ]'
check "hook: the same text in a file that is not on disk is checked on its own, and is refused" \
  'edit "$tmp/edit/gone.sh" "line one" "# the guard of the run" | grep -q "^  L1: \"guard\""'
check "hook: an Edit with an old_string that is not in the file is checked on its own" \
  'edit "$tmp/edit/heredoc.sh" "no such text" "# the guard of the run" | grep -q "count from the start of the edited text"'
check "hook: an Edit with a URL in a template literal of the file is not refused" \
  '[ -z "$(edit "$tmp/edit/template.ts" "  a" "  See https://example.com/x for the guard")" ]'
check "hook: an Edit of a line in a block comment of the file is refused, with the line of the file" \
  'out=$(edit "$tmp/edit/block.ts" " * The cache." " * Leverage the cache."); grep -q "^  L4: \"Leverage\"" <<<"$out" && grep -q "the lines of the file after the edit" <<<"$out"'
check "hook: an Edit does not report a hit on a line that it does not change" \
  '[ -z "$(edit "$tmp/edit/block.ts" " * The cache." " * The cache of the run.")" ]'
check "hook: a MultiEdit is checked in the file, with the lines of the file after all the edits" \
  'out=$(edit "$tmp/edit/heredoc.sh" "line one" "$(printf "# a guard\n# a seam\nline one")" "$(printf "line one\nEOF")" "$(printf "line one\nEOF\n# the guard")"); [ "$(grep -c "^  L" <<<"$out")" = 1 ] && grep -q "^  L6: \"guard\"" <<<"$out"'
check "hook: an Edit with replace_all reports each line that it changes" \
  'out=$(jq -n --arg p "$tmp/edit/all.ts" "{tool_name: \"Edit\", session_id: \"s\", tool_input: {file_path: \$p, old_string: \"// t\", new_string: \"// the guard t\", replace_all: true}}" | scripts/prose-lint --hook | jq -r ".hookSpecificOutput.permissionDecisionReason // empty"); [ "$(grep "^  L" <<<"$out" | cut -d: -f1 | tr -d " " | paste -sd,)" = "L3,L4" ]'

check "--github: a ::warning for each hit, a notice with the number of hits, and exit 1" \
  'out=$(scripts/prose-lint --github "$tmp/src/run.sh"); [ $? = 1 ] && [ "$out" = "$(printf "::warning file=%s,line=3::guard: check, precondition, gate, rejects X, protects Y\n::warning file=%s,line=4::seam: boundary, interface, join, handoff, cut point\n::notice::prose-lint: 2 hits" "$tmp/src/run.sh" "$tmp/src/run.sh")" ]'
check "--github: skips files of another type and files that do not exist" \
  'scripts/prose-lint --github "$tmp/dir/d.yml" "$tmp/dir/e.js" "$tmp/src/pytool" "$tmp/gone.md"'
check "--github: no file is no hit" 'scripts/prose-lint --github'
check "--github: a directory gives its prose and code files, as in file mode" \
  '[ "$(scripts/prose-lint --github "$tmp/dir" | grep "^::warning" | sed -E "s|^::warning file=$tmp/dir/([^,]+),.*|\1|" | sort | tr "\n" " ")" = "Makefile a.md sub/b.ts sub/c.sh sub/tool " ]'
mkdir -p "$tmp/link/docs/skills/x" "$tmp/link/.claude/skills"
printf 'a guard\n' >"$tmp/link/docs/skills/x/SKILL.md"
ln -s ../../docs/skills/x "$tmp/link/.claude/skills/x"
check "--github: a symlink to a directory gives no files, so its target file gives one warning" \
  '[ "$(cd "$tmp/link" && "$OLDPWD/scripts/prose-lint" --github docs/skills/x/SKILL.md .claude/skills/x | grep -c "^::warning")" = 1 ]'
check "file mode: a directory walk does not follow a symlink to a directory" \
  '[ "$(lint "$tmp/link")" = "1: guard" ]'
check "--github: a notice gives 1 hit for one hit" \
  '[ "$(scripts/prose-lint --github "$tmp/dir/a.md" | tail -n 1)" = "::notice::prose-lint: 1 hit" ]'
for i in $(seq 12); do echo "a guard"; done >"$tmp/src/many.md"
check "--github: a notice gives the number of all hits" \
  '[ "$(scripts/prose-lint --github "$tmp/src/many.md" | tail -n 1)" = "::notice::prose-lint: 12 hits" ]'

# A repo where a.md has a hit on line 1 before the PR, and the PR adds a hit on line 3 and a
# file b.md with a hit. c.md has a hit and no change.
g() { git -C "$tmp/repo" -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@" >/dev/null; }
mkdir -p "$tmp/repo"
g init -q
printf 'an old guard\nplain\n' >"$tmp/repo/a.md"
printf 'a guard\n' >"$tmp/repo/c.md"
g add . && g commit -q -m base
printf 'an old guard\nplain\na new guard\n' >"$tmp/repo/a.md"
printf 'plain\nthe seam\n' >"$tmp/repo/b.md"
g add . && g commit -q -m pr
gh_base() { (cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github --base HEAD~1 "$@"); }
check "--github --base: a hit on an unchanged line gives no warning, a hit on a changed line gives one" \
  'out=$(gh_base a.md); [ $? = 1 ] && [ "$(grep "^::warning" <<<"$out" | sed -E "s/::warning file=([^,]+),line=([0-9]+)::.*/\1:\2/")" = "a.md:3" ]'
check "--github --base: all the lines of a new file are changed lines" \
  '[ "$(gh_base b.md | grep -c "^::warning file=b.md,line=2::")" = 1 ]'
check "--github --base: the notice gives the number of the hits on changed lines" \
  '[ "$(gh_base a.md b.md | tail -n 1)" = "::notice::prose-lint: 2 hits" ]'
check "--github --base: a file with hits on unchanged lines only gives no output and exit 0" \
  'out=$(gh_base c.md); [ $? = 0 ] && [ -z "$out" ]'
check "--github --base: a SHA that is not a commit gives exit 2 and a message" \
  '(cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github --base nosuchsha a.md) >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -qx "prose-lint: --base nosuchsha: not a commit" "$tmp/err"'
check "--github --base: a SHA that is not a commit gives exit 2 also when there is no hit" \
  '(cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github --base nosuchsha --) >/dev/null 2>&1; [ $? = 2 ]'
check "--github --base: an empty SHA gives exit 2" \
  '(cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github --base "" a.md) >/dev/null 2>&1; [ $? = 2 ]'
check "--github --base: a SHA that starts with \"-\" is not an option of git" \
  '(cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github --base "--output=$tmp/inj" a.md) >/dev/null 2>&1; [ $? = 2 ] && [ ! -e "$tmp/inj" ]'
printf 'a guard\n' >"$tmp/outside.md"
check "--github --base: a failed git diff gives exit 2 and a message" \
  'gh_base "$tmp/outside.md" >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -qE "^prose-lint: git diff [0-9a-f]{40} -- .*/outside.md failed$" "$tmp/err"'
check "--github --base: no SHA prints the usage and exits 2" \
  'scripts/prose-lint --github --base >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -q "Usage:" "$tmp/err"'
check "--github: an option after a path prints the usage and exits 2" \
  '(cd "$tmp/repo" && "$OLDPWD/scripts/prose-lint" --github a.md --base HEAD~1) >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && grep -q "Usage:" "$tmp/err" && [ ! -s "$tmp/out" ]'
check "--github --base: \"--\" ends the options, and the paths after it are linted" \
  'out=$(gh_base -- a.md); [ $? = 1 ] && [ "$(grep "^::warning" <<<"$out" | sed -E "s/::warning file=([^,]+),line=([0-9]+)::.*/\1:\2/")" = "a.md:3" ]'

# A git that fails for some calls and gives the other calls to the real git. git 2.29 and
# earlier have no rev-parse --end-of-options; the rename list is the call with --name-status.
mkdir -p "$tmp/oldgit" "$tmp/norenames"
printf '#!/bin/bash\nfor a in "$@"; do [ "$a" = --end-of-options ] && { echo "fatal: Needed a single revision" >&2; exit 128; }; done\nexec %q "$@"\n' "$(command -v git)" >"$tmp/oldgit/git"
printf '#!/bin/bash\nfor a in "$@"; do [ "$a" = --name-status ] && exit 128; done\nexec %q "$@"\n' "$(command -v git)" >"$tmp/norenames/git"
chmod +x "$tmp/oldgit/git" "$tmp/norenames/git"
check "--github --base: a git that has no rev-parse --end-of-options still gets the commit" \
  'out=$(PATH="$tmp/oldgit:$PATH" gh_base a.md 2>"$tmp/err"); [ $? = 1 ] && [ "$(grep "^::warning" <<<"$out" | sed -E "s/::warning file=([^,]+),line=([0-9]+)::.*/\1:\2/")" = "a.md:3" ]'
check "--github --base: a failed list of the renamed files gives exit 2 and a message" \
  'PATH="$tmp/norenames:$PATH" gh_base a.md >"$tmp/out" 2>"$tmp/err"; [ $? = 2 ] && [ ! -s "$tmp/out" ] && grep -qE "^prose-lint: git diff -M [0-9a-f]{40} failed$" "$tmp/err"'

# A repo where line 3 of w.md has a hit in the base commit, and line 1 gets a hit in the working
# tree, with no commit. new.md is a new file that git does not track.
mkdir -p "$tmp/wt"
git -C "$tmp/wt" init -q
printf 'plain\nplain\nan old guard\n' >"$tmp/wt/w.md"
git -C "$tmp/wt" add . && git -C "$tmp/wt" -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q -m base
printf 'a new guard\nplain\nan old guard\n' >"$tmp/wt/w.md"
printf 'a guard\n' >"$tmp/wt/new.md"
gh_wt() { (cd "$tmp/wt" && "$OLDPWD/scripts/prose-lint" --github --base HEAD "$@"); }
check "--github --base: the changed lines come from the working tree, not from HEAD" \
  'out=$(gh_wt w.md); [ $? = 1 ] && [ "$(grep "^::warning" <<<"$out" | sed -E "s/::warning file=([^,]+),line=([0-9]+)::.*/\1:\2/")" = "w.md:1" ]'
check "--github --base: a file that git does not track has no changed line, so no warning" \
  'out=$(gh_wt new.md); [ $? = 0 ] && [ -z "$out" ]'

# gr REPO ARG... runs git in $tmp/REPO. gh_in REPO PATH... runs --github --base HEAD~1 in it.
gr() { local r=$1; shift; git -C "$tmp/$r" -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@" >/dev/null; }
gh_in() { local r=$1; shift; (cd "$tmp/$r" && "$OLDPWD/scripts/prose-lint" --github --base HEAD~1 "$@"); }

# A repo where the PR renames old.md, which has a hit on line 1, and changes no line. The PR
# also renames old2.md to sub/new2.md and adds a hit on line 12.
mkdir -p "$tmp/rn"
gr rn init -q
{ echo "an old guard"; for i in $(seq 10); do echo "plain $i"; done; } >"$tmp/rn/old.md"
cp "$tmp/rn/old.md" "$tmp/rn/old2.md"
gr rn add . && gr rn commit -q -m base
mkdir -p "$tmp/rn/sub"
gr rn mv old.md new.md && gr rn mv old2.md sub/new2.md
echo "a new guard" >>"$tmp/rn/sub/new2.md"
gr rn add . && gr rn commit -q -m pr
check "--github --base: a renamed file with no changed line gives no output and exit 0" \
  'out=$(gh_in rn new.md); [ $? = 0 ] && [ -z "$out" ]'
check "--github --base: a renamed file keeps only the hit on its changed line" \
  'out=$(gh_in rn sub/new2.md); [ $? = 1 ] && [ "$(grep "^::warning" <<<"$out" | sed -E "s/::warning file=([^,]+),line=([0-9]+)::.*/\1:\2/")" = "sub/new2.md:12" ]'

check "--github --base: a path outside the repo gives one fatal line of git diff and the message" \
  'gh_in rn "$tmp/outside.md" >/dev/null 2>"$tmp/err"; [ $? = 2 ] && [ "$(grep -c "^fatal:" "$tmp/err")" = 1 ] && grep -qE "^prose-lint: git diff [0-9a-f]{40} -- .*/outside.md failed$" "$tmp/err"'

# A repo where the PR adds a hit on line 2 of a file whose name has a backslash.
mkdir -p "$tmp/bs"
gr bs init -q
printf 'plain\n' >"$tmp/bs/"'x\tb.md'
gr bs add . && gr bs commit -q -m base
printf 'plain\na guard\n' >"$tmp/bs/"'x\tb.md'
gr bs add . && gr bs commit -q -m pr
check "--github --base: a backslash in the file name keeps the hits of the file" \
  'out=$(gh_in bs '"'"'x\tb.md'"'"'); [ $? = 1 ] && grep -qF "::warning file=x\tb.md,line=2::" <<<"$out"'

# A repo where a[1].md has a hit and no change, and the PR changes line 1 of a1.md.
mkdir -p "$tmp/gl"
gr gl init -q
printf 'a guard\n' >"$tmp/gl/a[1].md"
printf 'plain\n' >"$tmp/gl/a1.md"
gr gl add . && gr gl commit -q -m base
printf 'changed\n' >"$tmp/gl/a1.md"
gr gl add . && gr gl commit -q -m pr
check "--github --base: a path is not a glob: a[1].md does not get the changed lines of a1.md" \
  'out=$(gh_in gl "a[1].md"); [ $? = 0 ] && [ -z "$out" ]'

# A repo where the PR adds a hit to a.md and adds a file with a newline in its name.
mkdir -p "$tmp/nlb"
gr nlb init -q
printf 'plain\n' >"$tmp/nlb/a.md"
gr nlb add . && gr nlb commit -q -m base
printf 'plain\na guard\n' >"$tmp/nlb/a.md"
printf 'a guard\n' >"$tmp/nlb/x"$'\n'"y.md"
gr nlb add . && gr nlb commit -q -m pr
nlb_file="x"$'\n'"y.md"
check "--github --base: such a path gives a message and no warning, the other hits and the notice are printed, exit 2" \
  'out=$(gh_in nlb a.md "$nlb_file" 2>"$tmp/err"); [ $? = 2 ] && [ "$out" = "$(printf "::warning file=a.md,line=2::guard: check, precondition, gate, rejects X, protects Y\n::notice::prose-lint: 1 hit")" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$nlb_file")" ]'
check "--github --base: only such paths give a message, no output and exit 2" \
  'out=$(gh_in nlb "$nlb_file" 2>"$tmp/err"); [ $? = 2 ] && [ -z "$out" ] && [ "$(cat "$tmp/err")" = "$(nl_msg "$nlb_file")" ]'

# A copy of the script with a rule that has no hint, so the message is the fragment.
mkdir -p "$tmp/esc/scripts/prose-lint.d"
cp scripts/prose-lint "$tmp/esc/scripts/"
cp scripts/prose-lint.d/*.awk "$tmp/esc/scripts/prose-lint.d/"
printf 'pct 100%% guard\n' >"$tmp/esc/scripts/prose-lint.d/patterns"
printf '100%% guard\n' >"$tmp/esc/a,b:c.md"
check "--github: \",\" and \":\" in the file and \"%\" in the message are escaped" \
  '"$tmp/esc/scripts/prose-lint" --github "$tmp/esc/a,b:c.md" | head -n 1 | grep -qF "file=$tmp/esc/a%2Cb%3Ac.md,line=1::pct: \"100%25 guard\""'

# A copy of the script without comments-ts.awk: the comments of a .ts file cannot be extracted.
mkdir -p "$tmp/broken/scripts/prose-lint.d"
cp scripts/prose-lint "$tmp/broken/scripts/"
cp scripts/prose-lint.d/patterns scripts/prose-lint.d/comments-sh.awk "$tmp/broken/scripts/prose-lint.d/"
printf '// the guard\n' >"$tmp/broken/a.ts"
check "file mode: a file whose comments cannot be extracted gives exit 2 and a message" \
  '"$tmp/broken/scripts/prose-lint" "$tmp/broken/a.ts" >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -qx "prose-lint: cannot extract the comments of $tmp/broken/a.ts" "$tmp/err"'
check "--github: a file whose comments cannot be extracted gives exit 2 and a message" \
  '"$tmp/broken/scripts/prose-lint" --github "$tmp/broken/a.ts" >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -qx "prose-lint: cannot extract the comments of $tmp/broken/a.ts" "$tmp/err"'
check "hook: a write that cannot be checked is not refused, and the user sees that it was not checked" \
  'out=$(jq -n "{tool_name: \"Write\", session_id: \"s\", tool_input: {file_path: \"/x/a.ts\", content: \"// the guard\"}}" | "$tmp/broken/scripts/prose-lint" --hook 2>/dev/null); [ $? = 0 ] && [ "$(jq -r .systemMessage <<<"$out")" = "prose-lint: cannot extract the comments of /x/a.ts, not checked" ] && [ "$(jq -r ".hookSpecificOutput // empty" <<<"$out")" = "" ]'

check "--help: prints the usage on stdout and exits 0" \
  'scripts/prose-lint --help >"$tmp/out" 2>"$tmp/err" && grep -qF -- "--github [--base SHA] [--] PATH..." "$tmp/out" && [ ! -s "$tmp/err" ]'
check "no argument: prints the usage on stderr and exits 2" \
  'scripts/prose-lint >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -q "Usage:" "$tmp/err" && ! grep -q "command not found" "$tmp/err"'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
