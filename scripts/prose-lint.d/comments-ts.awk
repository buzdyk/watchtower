# scripts/prose-lint.d/comments-ts.awk: print the comment text of a .ts or .tsx file.
#
# Prints one line for each source line: the text of the comments on that line, without the
# markers, or an empty line. So the line numbers of the output are the line numbers of the
# source. Strings, template literals, regex literals and identifiers give no text.
#
# This is a scanner, not a parser. A string or a regex literal cannot span lines, so the scanner
# closes one at the end of the line: an apostrophe in JSX text hides the rest of its line only.

function is_word(ch) { return ch ~ /[A-Za-z0-9_$]/ }

# A "/" starts a regex literal after an operator, an open bracket or a keyword, or at the start.
# A "/" after "<" is the closing tag of JSX, as in "</p>", not a regex literal.
function regex_ok() {
  if (prev == "") return 1
  if (prev == "w") return lastword ~ /^(return|typeof|case|do|else|in|of|yield|await|void|delete|instanceof|new)$/
  return prev ~ /[(,=:[!&|?{};+*%>~^-]/
}

BEGIN { st = "code"; sp = 0; prev = ""; lastword = "" }

{
  line = $0; n = length(line); out = ""; i = 1
  # A continuation line of a block comment: drop the leading "*".
  if (st == "block" && match(line, /^[ \t]*\*/) && substr(line, RLENGTH + 1, 1) != "/") i = RLENGTH + 1
  while (i <= n) {
    c = substr(line, i, 1); c2 = substr(line, i, 2)
    if (st == "block") {
      j = index(substr(line, i), "*/")
      if (j == 0) { out = out substr(line, i); i = n + 1 }
      else { out = out substr(line, i, j - 1); i += j + 1; st = "code" }
      continue
    }
    if (st == "tpl") {
      if (c == "\\") { i += 2; continue }
      if (c == "`") { st = "code"; prev = "x"; i++; continue }
      if (c2 == "${") { sp++; depth[sp] = 0; st = "code"; prev = "{"; i += 2; continue }
      i++; continue
    }
    if (c2 == "//") {
      rest = substr(line, i + 2); sub(/^\/+/, "", rest)
      out = out (out == "" ? "" : "  ") rest; break
    }
    if (c2 == "/*") {
      st = "block"; i += 2
      if (substr(line, i, 1) == "*" && substr(line, i + 1, 1) != "/") i++
      if (out != "") out = out "  "
      continue
    }
    if (c == "\"" || c == "'") {
      j = i + 1
      while (j <= n) { ch = substr(line, j, 1); if (ch == "\\") j += 2; else if (ch == c) break; else j++ }
      i = j + 1; prev = "x"; continue
    }
    if (c == "`") { st = "tpl"; i++; continue }
    if (c == "/" && regex_ok()) {
      j = i + 1; incls = 0
      while (j <= n) {
        ch = substr(line, j, 1)
        if (ch == "\\") { j += 2; continue }
        if (ch == "[") incls = 1
        else if (ch == "]") incls = 0
        else if (ch == "/" && !incls) break
        j++
      }
      if (j <= n) { i = j + 1; prev = "x"; continue }
    }
    if (is_word(c)) {
      j = i; while (j <= n && is_word(substr(line, j, 1))) j++
      lastword = substr(line, i, j - i); prev = "w"; i = j; continue
    }
    if (c == "{" && sp > 0) depth[sp]++
    if (c == "}" && sp > 0) {
      if (depth[sp] == 0) { sp--; st = "tpl"; i++; continue }
      depth[sp]--
    }
    if (c != " " && c != "\t") prev = c
    i++
  }
  print out
}
