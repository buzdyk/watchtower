#!/bin/bash
# Checks the docker-in-docker options and the mounts in .devcontainer/devcontainer.json, and
# .devcontainer/repos.sh, which makes repos/.
set -u
cd "$(dirname "$0")/.."
fails=0

check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}

# jsonc_of prints the value of a JS expression on j, the parsed JSONC file. The scan keeps "..."
# strings as they are, removes // and /* */ comments, and removes a comma before } or ]. Then
# JSON.parse reads the text.
jsonc_of() {
  node -e '
    const src = require("fs").readFileSync(process.argv[1], "utf8");
    let out = "";
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "\"") {
        let j = i + 1;
        while (j < src.length && src[j] !== "\"") j += src[j] === "\\" ? 2 : 1;
        out += src.slice(i, j + 1);
        i = j;
      } else if (c === "/" && src[i + 1] === "/") {
        while (i + 1 < src.length && src[i + 1] !== "\n") i++;
      } else if (c === "/" && src[i + 1] === "*") {
        const end = src.indexOf("*/", i + 2);
        i = end < 0 ? src.length : end + 1;
      } else if (c === "}" || c === "]") {
        out = out.replace(/,(\s*)$/, "$1") + c;
      } else {
        out += c;
      }
    }
    const j = JSON.parse(out);
    process.stdout.write(String(eval(process.argv[2])));
  ' "$1" "$2"
}

# pool_of prints the dockerDefaultAddressPool of the docker-in-docker feature in a JSONC file.
pool_of() {
  jsonc_of "$1" 'j.features["ghcr.io/devcontainers/features/docker-in-docker:2"].dockerDefaultAddressPool ?? ""'
}

pool=$(pool_of .devcontainer/devcontainer.json)
check "the devcontainer.json parses" '[ $? -eq 0 ]'
check "the daemon gets the 10.200.0.0/16 pool in /24 subnets" '[ "$pool" = "base=10.200.0.0/16,size=24" ]'

# The parse must read valid JSONC that has more than whole-line comments. Each case changes a
# temp copy of devcontainer.json with one sed expression. A copy that the expression does not
# change gives no pool: the case cannot pass without its JSONC.
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
pool_of_copy() {
  sed "$1" .devcontainer/devcontainer.json > "$tmp" &&
    ! cmp -s "$tmp" .devcontainer/devcontainer.json && pool_of "$tmp"
}
nomatch=$(pool_of_copy 's|no such text|x|')
check "a case whose sed expression changes nothing gives no pool" '[ -z "$nomatch" ]'
trailing=$(pool_of_copy 's|"v2",|"v2", // x|')
block=$(pool_of_copy 's|"v2",|/* x */ "v2", /* y\n z */|')
comma_obj=$(pool_of_copy 's|size=24"|size=24",|')
comma_arr=$(pool_of_copy 's|"redhat.vscode-yaml"|&,|')
slashes=$(pool_of_copy 's|"dockerDashComposeVersion"|"url": "https://a.b/c", "q": "x\\"//", &|')
want="base=10.200.0.0/16,size=24"
check "the parse reads a // comment at the end of a line" '[ "$trailing" = "$want" ]'
check "the parse reads a /* */ comment" '[ "$block" = "$want" ]'
check "the parse reads a comma before }" '[ "$comma_obj" = "$want" ]'
check "the parse reads a comma before ]" '[ "$comma_arr" = "$want" ]'
check "the parse keeps // in a string" '[ "$slashes" = "$want" ]'

# repos/ is a Docker volume, not a part of the bind mount of the workspace: the bind mount of
# macOS drops modes (WT-535). The volume name has the devcontainer id, so that two checkouts
# do not share one volume.
repos=$(jsonc_of .devcontainer/devcontainer.json \
  '(j.mounts ?? []).filter((m) => /(^|,)target=\/workspace\/repos(,|$)/.test(m)).join("\n")')
check "one mount has the target /workspace/repos" '[ -n "$repos" ] && [ "$(printf "%s\n" "$repos" | wc -l)" -eq 1 ]'
check "the mount of /workspace/repos is a volume" '[[ ,$repos, == *,type=volume,* ]]'
check "the volume name has the devcontainer id" '[[ ,$repos, == *",source=watchtower-repos-\${devcontainerId},"* ]]'

# A new volume belongs to root. repos.sh gives repos/ to the user before the clone. It runs in a
# temp workspace. The stubs of stat, id, sudo and git write their calls to a log. stat gives the
# owner in REPOS_UID, id gives 1000.
ws=$(mktemp -d)
trap 'rm -f "$tmp"; rm -rf "$ws"' EXIT
mkdir -p "$ws/.devcontainer" "$ws/bin"
cp .devcontainer/repos.sh "$ws/.devcontainer/"
printf '#!/bin/sh\necho "$REPOS_UID"\n' >"$ws/bin/stat"
printf '#!/bin/sh\necho 1000\n' >"$ws/bin/id"
printf '#!/bin/sh\necho "sudo $*" >>"$REPOS_LOG"\n' >"$ws/bin/sudo"
# The stub git makes the .git of a clone only at a relative path: a clone at an absolute path, /workspace/repos/<name>,
# writes only to the log.
printf '#!/bin/sh\necho "git $*" >>"$REPOS_LOG"\ncase "$1 $3" in "clone /"*) ;; clone*) mkdir -p "$3/.git" ;; esac\nexit 0\n' >"$ws/bin/git"
chmod +x "$ws/bin"/*
# run_repos runs repos.sh, or the script REPOS_SH of $ws/.devcontainer, with the owner of repos/ in $1, GH_TOKEN in $2
# (default x) and WATCHTOWER_TOKEN in REPOS_TOKEN (default empty). HOME is $ws/home. The output goes to $out.
run_repos() {
  rm -rf "$ws/repos" "$ws/home"
  : >"$ws/log"
  REPOS_UID=$1 REPOS_LOG="$ws/log" GH_TOKEN=${2-x} WATCHTOWER_TOKEN=${REPOS_TOKEN-} HOME="$ws/home" \
    PATH="$ws/bin:$PATH" bash "$ws/.devcontainer/${REPOS_SH:-repos.sh}" >"$ws/out" 2>&1
  rc=$?
  log=$(cat "$ws/log")
  out=$(cat "$ws/out")
}
clone="git clone https://github.com/buzdyk/watchtower.git repos/watchtower"
run_repos 0
check "repos.sh gives a repos/ of root to the user before the clone" \
  '[ $rc -eq 0 ] && [ "$log" = "$(printf "sudo chown 1000:1000 repos\n%s" "$clone")" ]'
run_repos 1000
check "repos.sh does not run chown on a repos/ of the user" '[ $rc -eq 0 ] && [ "$log" = "$clone" ]'
check "repos.sh gives the clone the compose project watchtower-runner" \
  '[ "$(cat "$ws/repos/watchtower/.env")" = "COMPOSE_PROJECT_NAME=watchtower-runner" ]'
run_repos 1000 ""
check "repos.sh with no GH_TOKEN and no clone stops with exit 1, before git clone" \
  '[ $rc -eq 1 ] && [[ $log != *"git clone"* ]]'
check "post-create.sh runs repos.sh" 'grep -qxF "bash .devcontainer/repos.sh" .devcontainer/post-create.sh'

# The watchtower devcontainer and the template of a project devcontainer make and join the shared network (ADR 0033).
# The api of the watchtower devcontainer is at http://watchtower:8100 on it.
net='docker network create watchtower-shared >/dev/null 2>&1 || docker network inspect watchtower-shared >/dev/null'
wt_init=$(jsonc_of .devcontainer/devcontainer.json 'j.initializeCommand')
wt_args=$(jsonc_of .devcontainer/devcontainer.json 'j.runArgs.join(" ")')
check "the watchtower devcontainer makes the shared network" '[[ $wt_init == *"$net"* ]]'
check "the watchtower devcontainer joins the shared network with the alias watchtower" \
  '[[ " $wt_args " == *" --network watchtower-shared --network-alias watchtower "* ]]'
tpl=devcontainer/project/.devcontainer
tpl_init=$(jsonc_of $tpl/devcontainer.json 'j.initializeCommand')
tpl_args=$(jsonc_of $tpl/devcontainer.json 'j.runArgs.join(" ")')
check "the project template makes the shared network" '[[ $tpl_init == *"$net"* ]]'
check "the project template joins the shared network" '[[ " $tpl_args " == *" --network watchtower-shared "* ]]'
check "the project template reads the api of the watchtower devcontainer" \
  '[ "$(jsonc_of $tpl/devcontainer.json "j.containerEnv.WATCHTOWER_API_URL")" = http://watchtower:8100 ]'
# Two devcontainers that start at the same time: the other devcontainer makes the network while this one makes its
# first docker call. The stub docker gives that order: the create fails with "already exists", and an inspect passes
# only after the first call. run_init runs the initializeCommand of $1 in a temp checkout with the stub docker, and
# prints its exit code.
run_init() {
  local d
  d=$(mktemp -d)
  mkdir -p "$d/bin" "$d/home" "$d/ws/.devcontainer"
  printf '%s\n' '#!/bin/sh' \
    'made=; [ -f "$0.called" ] && made=1; : >"$0.called"' \
    'case "$1 $2" in' \
    '  "network create") echo "Error response from daemon: network with name $3 already exists" >&2; exit 1 ;;' \
    '  "network inspect") [ -n "$made" ] && exit 0; exit 1 ;;' \
    'esac' \
    'exit 1' >"$d/bin/docker"
  chmod +x "$d/bin/docker"
  (cd "$d/ws" && HOME="$d/home" PATH="$d/bin:$PATH" sh -c "$(jsonc_of "$OLDPWD/$1" 'j.initializeCommand')" >/dev/null 2>&1)
  echo $?
  rm -rf "$d"
}
check "the watchtower devcontainer starts when another devcontainer makes the shared network at the same time" \
  '[ "$(run_init .devcontainer/devcontainer.json)" = 0 ]'
check "the project template starts when another devcontainer makes the shared network at the same time" \
  '[ "$(run_init $tpl/devcontainer.json)" = 0 ]'
check "the project template has the feature watchtower-runner" \
  '[ "$(jsonc_of $tpl/devcontainer.json "JSON.stringify(j.features[\"./watchtower-runner\"])")" = "{}" ]'
home=$(jsonc_of $tpl/devcontainer.json \
  '(j.mounts ?? []).filter((m) => /(^|,)target=\/home\/vscode\/\.watchtower(,|$)/.test(m)).join("\n")')
check "the project template mounts the volume of the devcontainer at ~/.watchtower" \
  '[ "$home" = "source=watchtower-project-home-\${devcontainerId},target=/home/vscode/.watchtower,type=volume" ]'
check "the project template mounts ~/.claude for the Claude login" \
  '[ "$(jsonc_of $tpl/devcontainer.json "j.mounts.filter((m) => m.includes(\"target=/home/vscode/.claude,\")).length")" = 1 ]'
check "the feature starts the runner and the supervisor on each start" \
  '[ "$(jsonc_of $tpl/watchtower-runner/devcontainer-feature.json "j.postStartCommand")" = "watchtower start" ]'
keys=$(sed -n 's/^\([A-Z_]*\)=.*/\1/p' $tpl/.env.example | tr '\n' ' ')
check "the .env.example of the template has the keys of a project" \
  '[ "$keys" = "GH_TOKEN LINEAR_TOKEN WATCHTOWER_TOKEN WATCHTOWER_TEAM WATCHTOWER_REPO " ]'

# scripts/project-devcontainer copies the template, keeps a file that the project has, and copies the bin of the
# runner package into the feature.
proj=$(mktemp -d)
mkdir -p "$proj/.devcontainer"
echo '{ "name": "mine" }' >"$proj/.devcontainer/devcontainer.json"
out=$(scripts/project-devcontainer "$proj")
check "project-devcontainer keeps the devcontainer.json of the project" \
  '[ "$(cat "$proj/.devcontainer/devcontainer.json")" = "{ \"name\": \"mine\" }" ] && [[ $out == *"kept    $proj/.devcontainer/devcontainer.json"* ]]'
check "project-devcontainer makes the other files of the template" \
  'cmp -s $tpl/post-create.sh "$proj/.devcontainer/post-create.sh" && cmp -s $tpl/repos.sh "$proj/.devcontainer/repos.sh" && cmp -s $tpl/.env.example "$proj/.devcontainer/.env.example"'
check "project-devcontainer copies the feature with the bin of the runner package" \
  'cmp -s packages/runner/bin/watchtower "$proj/.devcontainer/watchtower-runner/watchtower" && [ -x "$proj/.devcontainer/watchtower-runner/watchtower" ] && [ -x "$proj/.devcontainer/watchtower-runner/install.sh" ]'
check "project-devcontainer copies the lock of the features" \
  'cmp -s $tpl/devcontainer-lock.json "$proj/.devcontainer/devcontainer-lock.json"'
rm -rf "$proj"

# .devcontainer/.env and .devcontainer/.claude.json.seed of a project hold tokens: project-devcontainer puts them in
# the .gitignore of the project, once. The .gitignore of the project has a last line with no newline.
proj=$(mktemp -d)
git -C "$proj" init -q
printf 'node_modules/' >"$proj/.gitignore"
scripts/project-devcontainer "$proj" >/dev/null && scripts/project-devcontainer "$proj" >/dev/null
check "project-devcontainer makes git ignore .devcontainer/.env and .devcontainer/.claude.json.seed" \
  'git -C "$proj" check-ignore -q .devcontainer/.env && git -C "$proj" check-ignore -q .devcontainer/.claude.json.seed'
check "project-devcontainer keeps the lines of the .gitignore, and adds each line once" \
  '[ "$(cat "$proj/.gitignore")" = "$(printf "node_modules/\n.devcontainer/.env\n.devcontainer/.claude.json.seed")" ]'
rm -rf "$proj"

# The repos.sh of the template clones only to /workspace/repos/<name>. It runs in the harness of run_repos. The bad
# paths are in $ws, so that a repos.sh that clones anyway writes only there.
cp $tpl/repos.sh "$ws/.devcontainer/project-repos.sh"
for bad in "" "$ws/elsewhere"; do
  WATCHTOWER_REPO=$bad REPOS_SH=project-repos.sh run_repos 1000
  check "the repos.sh of the template with WATCHTOWER_REPO '$bad' stops with exit 1, before git clone" \
    '[ $rc -eq 1 ] && [ -z "$log" ]'
done
# The rows of the table of WT-995. A team token starts with wtp.: with it and an empty WATCHTOWER_REPO, repos.sh gives
# repos/ and ~/.watchtower to the user, and makes no clone. The runner clones the repo.
team=wtp.payload.secret
WATCHTOWER_REPO='' REPOS_TOKEN=$team REPOS_SH=project-repos.sh run_repos 0
check "the repos.sh of the template with a team token and no WATCHTOWER_REPO gives repos/ and ~/.watchtower to the user, with no clone" \
  '[ $rc -eq 0 ] && [ "$log" = "$(printf "sudo chown 1000:1000 repos\nsudo chown 1000:1000 %s" "$ws/home/.watchtower")" ] && [ -d "$ws/home/.watchtower" ] && [[ $out == *"the runner clones the repo into \$WATCHTOWER_HOME/repos/<name>"* ]]'
WATCHTOWER_REPO='' REPOS_TOKEN=$team REPOS_SH=project-repos.sh run_repos 1000
check "the repos.sh of the template with a team token does not run chown on a repos/ and ~/.watchtower of the user" \
  '[ $rc -eq 0 ] && [ -z "$log" ]'
# WATCHTOWER_REPO in /workspace/repos/: as with no team token. The name has no .git, and the stub git makes none there.
name=/workspace/repos/wt-995-no-such-clone
for token in "" secret $team; do
  WATCHTOWER_REPO=$name REPOS_TOKEN=$token REPOS_SH=project-repos.sh run_repos 1000
  check "the repos.sh of the template with WATCHTOWER_TOKEN '$token' and WATCHTOWER_REPO in /workspace/repos/ clones the origin" \
    '[ $rc -eq 0 ] && [ "$log" = "$(printf "git remote get-url origin\ngit clone  %s" "$name")" ]'
  WATCHTOWER_REPO=$name REPOS_TOKEN=$token REPOS_SH=project-repos.sh run_repos 1000 ""
  check "the repos.sh of the template with WATCHTOWER_TOKEN '$token', WATCHTOWER_REPO in /workspace/repos/ and no GH_TOKEN stops with exit 1, before git clone" \
    '[ $rc -eq 1 ] && [[ $log != *"git clone"* ]]'
done
# ~/.watchtower is a volume in each row: watchtower start writes the packages of the runner there, also with a clone at
# WATCHTOWER_REPO.
WATCHTOWER_REPO=$name REPOS_SH=project-repos.sh run_repos 0
check "the repos.sh of the template with WATCHTOWER_REPO in /workspace/repos/ gives repos/ and a ~/.watchtower of root to the user, before the clone" \
  '[ $rc -eq 0 ] && [ "$log" = "$(printf "sudo chown 1000:1000 repos\nsudo chown 1000:1000 %s\ngit remote get-url origin\ngit clone  %s" "$ws/home/.watchtower" "$name")" ]'
WATCHTOWER_REPO="$ws/elsewhere" REPOS_TOKEN=$team REPOS_SH=project-repos.sh run_repos 1000
check "the repos.sh of the template with a team token and WATCHTOWER_REPO out of /workspace/repos/ stops with exit 1, before git clone" \
  '[ $rc -eq 1 ] && [ -z "$log" ]'
# With no token, the global token or a token of another form, an empty WATCHTOWER_REPO stops repos.sh. The message names
# both ways.
for token in "" secret wtx.payload.secret; do
  WATCHTOWER_REPO='' REPOS_TOKEN=$token REPOS_SH=project-repos.sh run_repos 0
  check "the repos.sh of the template with WATCHTOWER_TOKEN '$token' and no WATCHTOWER_REPO stops with exit 1, before git clone, and names both ways" \
    '[ $rc -eq 1 ] && [ -z "$log" ] && [[ $out == *"set it to /workspace/repos/<name>"* ]] && [[ $out == *"team token"* ]]'
done

# The install of the feature needs the bin watchtower that project-devcontainer copies into the feature.
feat=$(mktemp -d)
cp $tpl/watchtower-runner/install.sh "$feat/"
out=$(sh "$feat/install.sh" 2>&1); rc=$?
check "the install of the feature with no bin watchtower stops with exit 1" \
  '[ $rc -eq 1 ] && [[ $out == *"no bin watchtower in the feature"* ]]'
rm -rf "$feat"

# Version 2.17.0 of the docker-in-docker feature has the dockerDefaultAddressPool option. The lock of the watchtower
# devcontainer and the lock of the template must not go below it.
for lock in .devcontainer/devcontainer-lock.json $tpl/devcontainer-lock.json; do
  version=$(node -e '
    const lock = require(process.argv[1]);
    process.stdout.write(lock.features["ghcr.io/devcontainers/features/docker-in-docker:2"].version);
  ' "./$lock")
  check "the locked feature version of $lock has the dockerDefaultAddressPool option" \
    '[ "$(printf "2.17.0\n%s\n" "$version" | sort -V | head -1)" = "2.17.0" ]'
done
# The template locks each feature of its devcontainer.json but the local feature ./watchtower-runner.
check "the lock of the template has each feature of the template from a registry" \
  '[ "$(jsonc_of $tpl/devcontainer.json "Object.keys(j.features).filter((f) => !f.startsWith(\"./\")).sort().join(\" \")")" = "$(node -e "process.stdout.write(Object.keys(require(process.argv[1]).features).sort().join(\" \"))" "./$tpl/devcontainer-lock.json")" ]'

[ $fails -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
