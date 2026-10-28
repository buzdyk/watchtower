# scripts/prose-lint.d/comments-sh.awk: print the "#" comment text of a shell script or a Makefile.
#
# Prints one line for each source line: the comment text on that line, or an empty line. So the
# line numbers of the output are the line numbers of the source.
#
# The shebang gives no text. A "#" starts a comment at the start of a word, outside quotes, so "$#",
# "${#x}" and a "#" inside quotes give no text. The body of a here-document gives no text.
# A "<<" in "$(( ))" or "(( ))" is a shift, and "<<<" is a here-string: neither starts a here-document.
# Set make=1 for a Makefile: make reads it line by line, so a quote closes at the end of the line.

BEGIN { sq = 0; dq = 0; hd = ""; ar = 0 }

NR == 1 && /^#!/ { print ""; next }

hd != "" {
  t = $0
  if (hdtab) sub(/^\t+/, "", t)
  if (t == hd) hd = ""
  print ""; next
}

{
  line = $0; n = length(line); out = ""; i = 1; prevc = " "; pending = ""
  if (make) { sq = 0; dq = 0 }
  while (i <= n) {
    c = substr(line, i, 1)
    # sq is 2 in a $'...' string, where a backslash escapes the next character.
    if (sq) {
      if (sq == 2 && c == "\\") { i += 2; continue }
      if (c == "'") sq = 0
      prevc = "x"; i++; continue
    }
    if (dq) {
      if (c == "\\") { i += 2; continue }
      if (c == "\"") dq = 0
      prevc = "x"; i++; continue
    }
    if (c == "\\") { prevc = "x"; i += 2; continue }
    if (!make && substr(line, i, 2) == "$'") { sq = 2; i += 2; continue }
    if (c == "'") { sq = 1; i++; continue }
    if (c == "\"") { dq = 1; i++; continue }
    if (c == "#" && prevc ~ /[ \t;|&()]/) { out = substr(line, i); sub(/^#+/, "", out); break }
    # ar counts the open parentheses of an arithmetic expression. A "((" right after a reserved word,
    # as in "for((" or "while((", also starts one.
    if (!make && ar == 0 && (substr(line, i, 3) == "$((" || (substr(line, i, 2) == "((" &&
        (prevc ~ /[ \t;|&(]/ || substr(line, 1, i - 1) ~ /(^|[ \t;|&(])(for|while|until|if|elif|then|do|else|!)$/)))) {
      ar = 2; i += (c == "$" ? 3 : 2); prevc = "("; continue
    }
    if (ar) { if (c == "(") ar++; else if (c == ")") ar--; prevc = c; i++; continue }
    if (!make && substr(line, i, 3) == "<<<") { i += 3; prevc = "x"; continue }
    if (!make && substr(line, i, 2) == "<<" &&
        match(substr(line, i), /^<<-?[ \t]*['"\\]?[A-Za-z_][A-Za-z0-9_]*/)) {
      word = substr(line, i, RLENGTH)
      hdtab = (substr(word, 3, 1) == "-")
      sub(/^<<-?[ \t]*['"\\]?/, "", word)
      pending = word; i += RLENGTH; prevc = "x"
      if (substr(line, i, 1) == "'" || substr(line, i, 1) == "\"") i++
      continue
    }
    prevc = c; i++
  }
  if (pending != "") hd = pending
  print out
}
