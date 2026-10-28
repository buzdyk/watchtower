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
  'scripts/prose-lint --help >"$tmp/out" 2>"$tmp/err" && grep -qF -- "--github PATH..." "$tmp/out" && [ ! -s "$tmp/err" ]'
check "no argument: prints the usage on stderr and exits 2" \
  'scripts/prose-lint >/dev/null 2>"$tmp/err"; [ $? = 2 ] && grep -q "Usage:" "$tmp/err" && ! grep -q "command not found" "$tmp/err"'

[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
