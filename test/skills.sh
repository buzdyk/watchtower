#!/bin/bash
# Checks make skills and make bundle-export (ADR 0034, WT-793) against a fake api, in a temp git checkout with the
# .gitignore of this checkout and a tracked scripts/prose-lint.
set -u
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
pid=
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null; rm -rf "$tmp"' EXIT
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# The fake api answers GET /teams/WT/bundle with the JSON of $tmp/bundle.json, and 404 when the file is missing.
# It writes its port to $tmp/api.port.
node -e '
const fs = require("fs");
require("http").createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  let body = null;
  try { body = fs.readFileSync(process.argv[1] + "/bundle.json", "utf8"); } catch {}
  if (req.url === "/teams/WT/bundle" && body) return res.end(body);
  res.statusCode = 404;
  res.end(JSON.stringify({ error: "team WT has no bundle" }));
}).listen(0, function () {
  fs.writeFileSync(process.argv[1] + "/api.port.tmp", String(this.address().port));
  fs.renameSync(process.argv[1] + "/api.port.tmp", process.argv[1] + "/api.port");
});' "$tmp" &
pid=$!
for _ in $(seq 50); do [ -s "$tmp/api.port" ] && break; sleep 0.1; done
port=$(cat "$tmp/api.port")

repo="$tmp/repo"
mkdir -p "$repo/scripts"
cp .gitignore "$repo/.gitignore"
printf '#!/bin/sh\n# the git copy\n' > "$repo/scripts/prose-lint" && chmod 755 "$repo/scripts/prose-lint"
git -C "$repo" init -q -b main
git -C "$repo" add -A
git -C "$repo" -c user.name=t -c user.email=t@t commit -q -m init

# A failed command exits 1, and make then exits 2 with a line of its own after the reason.
reason() { head -n 1 <<<"$1"; }

# Writes a version to $tmp/bundle.json: the number, then path:executable:content triples.
bundle() {
  node -e '
const [number, ...rest] = process.argv.slice(1);
const files = rest.map((t) => { const [path, x, content] = t.split(":"); return { path, executable: x === "1", content }; });
process.stdout.write(JSON.stringify({ id: "v" + number, bundle: "wt", number: Number(number), note: "", createdAt: "2026-11-13T00:00:00.000Z", files }));
' "$@" > "$tmp/bundle.json"
}
m() {
  make --no-print-directory -s -f Makefile BUNDLE_ROOT="$repo" WATCHTOWER_API_URL="http://localhost:$port" "$@"
}
snapshot() { (cd "$repo" && find . -path ./.git -prune -o -print | sort && cat .bundles/skills.json 2>/dev/null); }

# No bundle, then no api: the command exits 1, make exits 2, and no file changes.
before=$(snapshot)
out=$(m skills 2>&1); rc=$?
check "skills with no bundle fails (make exits 2) with the reason" '[ $rc -eq 2 ] && [ "$(reason "$out")" = "skills: team WT has no bundle, or its bundle has no version: make up seeds it" ]'
check "skills with no bundle changes no file" '[ "$(snapshot)" = "$before" ]'
out=$(make --no-print-directory -s -f Makefile BUNDLE_ROOT="$repo" WATCHTOWER_API_URL="http://127.0.0.1:1" skills 2>&1); rc=$?
check "skills with no api fails (make exits 2) with the reason" '[ $rc -eq 2 ] && [[ "$(reason "$out")" == "skills: the api at http://127.0.0.1:1 did not answer: "*"Start the stack with make up" ]]'
check "skills with no api changes no file" '[ "$(snapshot)" = "$before" ]'

bundle 1 "docs/skills/adr/SKILL.md:0:adr" "docs/skills/handoff-pr/SKILL.md:0:handoff" "docs/agents/prose.md:0:prose" \
  "scripts/open-threads:1:threads" "scripts/prose-lint:1:bundle copy"
out=$(m skills 2>&1); rc=$?
check "skills writes each file of the version" '[ $rc -eq 0 ] && [ "$(cat "$repo/docs/skills/handoff-pr/SKILL.md")" = handoff ] && [ "$(cat "$repo/docs/agents/prose.md")" = prose ]'
check "skills gives an executable file mode 0755 and another file 0644" \
  '[ "$(stat -c %a "$repo/scripts/open-threads")" = 755 ] && [ "$(stat -c %a "$repo/docs/agents/prose.md")" = 644 ]'
check "skills links each skill" '[ "$(readlink "$repo/.claude/skills/handoff-pr")" = ../../docs/skills/handoff-pr ] && [ "$(cat "$repo/.claude/skills/adr/SKILL.md")" = adr ]'
check "skills does not write a path that git tracks, and prints it as skipped" \
  '[ "$(cat "$repo/scripts/prose-lint")" = "$(printf "#!/bin/sh\n# the git copy")" ] && grep -qx "skills: skipped scripts/prose-lint, which git tracks" <<<"$out"'
check "skills prints the version" 'grep -qx "skills: version 1 of bundle wt: 4 files and 2 links" <<<"$out"'
check "git status shows no change after skills" '[ -z "$(git -C "$repo" status --porcelain --untracked-files=all)" ]'

printf 'mine\n' > "$repo/docs/skills/notes.md"
bundle 2 "docs/skills/handoff-pr/SKILL.md:0:handoff 2" "scripts/open-threads:1:threads"
out=$(m skills 2>&1); rc=$?
check "skills again removes the files and links of the last export that the new version does not have" \
  '[ $rc -eq 0 ] && [ ! -e "$repo/docs/skills/adr" ] && [ ! -L "$repo/.claude/skills/adr" ] && [ ! -e "$repo/docs/agents" ] && grep -qx "skills: removed docs/agents/prose.md, which version 2 does not have" <<<"$out"'
check "skills again touches no other file" '[ "$(cat "$repo/docs/skills/notes.md")" = mine ] && [ "$(cat "$repo/docs/skills/handoff-pr/SKILL.md")" = "handoff 2" ] && [ -L "$repo/.claude/skills/handoff-pr" ]'

out=$(m bundle-export 2>&1); rc=$?
check "bundle-export writes the current version to .bundles/wt.json" \
  '[ $rc -eq 0 ] && [ "$out" = "bundle-export: version 2 of bundle wt to .bundles/wt.json" ] && node -e "require(\"assert\").deepStrictEqual(require(process.argv[1]), require(process.argv[2]))" "$repo/.bundles/wt.json" "$tmp/bundle.json"'
check "git status shows no change after bundle-export" '[ -z "$(git -C "$repo" status --porcelain --untracked-files=all)" ]'
out=$(m bundle-export BUNDLE_SEED_FILE=out/v.json 2>&1); rc=$?
check "bundle-export writes to BUNDLE_SEED_FILE from the top of the checkout" '[ $rc -eq 0 ] && [ -s "$repo/out/v.json" ]'
rm "$tmp/bundle.json"
before=$(snapshot)
out=$(m bundle-export 2>&1); rc=$?
check "bundle-export with no bundle fails (make exits 2) with the reason, and keeps the old file" \
  '[ $rc -eq 2 ] && [ "$(reason "$out")" = "bundle-export: team WT has no bundle, or its bundle has no version: make up seeds it" ] && [ "$(snapshot)" = "$before" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
