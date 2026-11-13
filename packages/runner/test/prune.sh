#!/bin/bash
# Checks bin/prune, the docker prune of the runner, with the stub docker of test/stub-docker.sh. The real docker
# is not used. make prune calls bin/prune, and test/make.sh checks that call.
set -u
cd "$(dirname "$0")/../../.."
# The checks use the default PRUNE_AGE of 72h and no run marker, not the values of the shell.
unset WATCHTOWER_RUN PRUNE_AGE
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ds="$tmp/docker"
mkdir -p "$ds/containers"
fails=0
check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi
}
# reset <network>...: no calls and no containers. Without a network, the stub docker is not reachable.
reset() {
  : > "$ds/calls"
  rm -f "$ds/ps-stale" "$ds/container-fails" "$ds"/containers/*
  if [ $# -gt 0 ]; then printf '%s\n' "$@" > "$ds/networks"; else rm -f "$ds/networks"; fi
}
# p [VAR=value]...: runs bin/prune in the cwd of the test with the stub docker, and the env of the arguments.
p() { (cd "$tmp" && env "$@" DOCKER="sh $OLDPWD/test/stub-docker.sh $ds" "$OLDPWD/packages/runner/bin/prune"); }

# The container step selects the containers itself, by the time that they stopped, and
# removes them with docker rm. The volume and build cache prunes have no -a or --all, so a named
# volume, the anonymous volume of a kept container and build cache in use stay. Images, networks
# and the bind mounts stay because the prune makes no other docker call and touches no file.
# ago <seconds> gives the RFC 3339 time of that many seconds ago, as docker inspect gives it.
ago() { date -u -d "@$(( $(date +%s) - $1 ))" +%Y-%m-%dT%H:%M:%S.123456789Z; }
zero=0001-01-01T00:00:00Z
# ctr <name> <status> <Created> <FinishedAt>: a container with the id id-<name>.
ctr() { echo "$2 $3 $4 /$1" > "$ds/containers/id-$1"; }
day=86400
prune_set() {
  reset other_default
  ctr bad-date exited "$(ago $((5 * day)))" not-a-time
  ctr zero-finished dead "$(ago $((5 * day)))" $zero
  ctr created-old created "$(ago $((4 * day)))" $zero
  ctr created-young created "$(ago 3600)" $zero
  ctr exited-old exited "$(ago $((5 * day)))" "$(ago $((4 * day)))"
  ctr pin exited "$(ago $((5 * day)))" "$(ago 600)"
  ctr running running "$(ago $((5 * day)))" $zero
  ctr running-stale running "$(ago $((5 * day)))" "$(ago $((4 * day)))"
  echo id-running-stale > "$ds/ps-stale"
}
has() { [ -e "$ds/containers/id-$1" ]; }
prune_set
mkdir -p "$tmp/pg" && echo keep > "$tmp/pg/PG_VERSION"
out=$(p 2>&1); rc=$?
check "prune lists the stopped containers, inspects them in one call, removes the old ones, then runs the two prunes" '[ $rc -eq 0 ] && [ "$(cat "$ds/calls")" = "docker info
docker ps -aq --filter status=exited --filter status=created --filter status=dead
docker inspect -f {{.Id}} {{.State.Status}} {{.Created}} {{.State.FinishedAt}} {{.Name}} id-bad-date id-created-old id-created-young id-exited-old id-pin id-running-stale id-zero-finished
docker rm id-created-old id-exited-old
docker volume prune -f
docker builder prune -f --filter until=72h" ]'
check "prune keeps an exited container created 5 days ago and stopped 10 minutes ago" 'has pin && [[ $out != *"removed pin"* ]]'
check "prune removes an exited container that stopped more than PRUNE_AGE ago and prints its name" '! has exited-old && [[ $out == *"prune: removed exited-old"* ]]'
check "prune removes a container that never started, created more than PRUNE_AGE ago" '! has created-old && [[ $out == *"prune: removed created-old"* ]]'
check "prune keeps a container that never started, created less than PRUNE_AGE ago" 'has created-young && [[ $out != *"removed created-young"* ]]'
check "prune keeps a running container, also one that started after the ps, and calls rm without -f or -v" 'has running && has running-stale && ! grep -E "^docker rm .*(-f|-v|--force|--volumes)" "$ds/calls"'
check "prune keeps a container whose time date cannot read and warns" 'has bad-date && [[ $out == *"prune: kept id-bad-date, the age check failed"* ]]'
check "prune keeps an exited or dead container with the zero FinishedAt of Docker and warns" 'has zero-finished && [[ $out == *"prune: kept id-zero-finished, the age check failed"* ]]'
check "prune prints the number of removed containers in place of the Docker total of the container step" '[[ $out == *"prune: containers removed: 2"* ]] && [[ $out != *"(container)"* ]]'
check "prune removes no named volume and no build cache in use: no -a, no --all" '! grep -E -- " (-a|--all)( |$)" "$ds/calls"'
check "prune touches no image, network, other container or bind mount" '! grep -E "docker (image|network|system|container|stop|kill|compose)" "$ds/calls" && [ "$(grep "^docker rm" "$ds/calls")" = "docker rm id-created-old id-exited-old" ] && grep -qx other_default "$ds/networks" && [ "$(cat "$tmp/pg/PG_VERSION")" = keep ]'
check "prune prints the space that the volume and build cache steps freed" '[ "$(grep -cE "^Total( reclaimed space)?:" <<<"$out")" -eq 2 ] && [[ $out == *"(volume)"* && $out == *"(builder)"* ]]'

reset other_default
ctr pin exited "$(ago $((5 * day)))" "$(ago 600)"
out=$(p 2>&1); rc=$?
check "prune with no stopped container past PRUNE_AGE makes no rm call and removes 0 containers" '[ $rc -eq 0 ] && has pin && ! grep -q "^docker rm" "$ds/calls" && [[ $out == *"prune: containers removed: 0"* ]]'
reset other_default
out=$(p 2>&1); rc=$?
check "prune with no stopped container makes no inspect and no rm call" '[ $rc -eq 0 ] && ! grep -qE "^docker (inspect|rm)" "$ds/calls" && [[ $out == *"prune: containers removed: 0"* ]]'

for age in 24h 30m 90s; do
  case $age in 24h) s=$((24 * 3600)) ;; 30m) s=1800 ;; 90s) s=90 ;; esac
  reset other_default
  ctr young exited "$(ago $((5 * day)))" "$(ago $((s - 30)))"
  ctr old exited "$(ago $((5 * day)))" "$(ago $((s + 30)))"
  out=$(p PRUNE_AGE=$age 2>&1); rc=$?
  check "prune PRUNE_AGE=$age removes a container stopped more than $age ago, keeps a younger one, and gives the age to the build cache prune" '[ $rc -eq 0 ] && has young && ! has old && grep -qx "docker builder prune -f --filter until=$age" "$ds/calls"'
done
for age in 72 72d 1.5h 1h30m h -1h "" "72h x"; do
  reset other_default
  out=$(p PRUNE_AGE="$age" 2>&1); rc=$?
  check "prune PRUNE_AGE=\"$age\" fails, says why and makes no docker call" '[ $rc -ne 0 ] && [[ $out == *"prune: PRUNE_AGE must be a whole number of h, m or s"* ]] && [ ! -s "$ds/calls" ]'
done

for call in ps inspect rm; do
  prune_set; echo "$call" > "$ds/container-fails"
  out=$(p 2>&1); rc=$?
  check "a failed docker $call warns, the volume and build cache steps run, prune exits non-zero" '[ $rc -ne 0 ] && [[ $out == *"prune: warning, the container prune failed"* ]] && [ "$(grep -c " prune -f" "$ds/calls")" -eq 2 ] && [ "$(grep -cE "^Total( reclaimed space)?:" <<<"$out")" -eq 2 ]'
done
check "a failed docker rm still reports the containers that it removed" '! has exited-old && has created-old && [[ $out == *"prune: containers removed: 1"* ]]'
for step in volume builder; do
  reset other_default; echo "$step" > "$ds/prune-fails"
  name=$step; [ "$step" = builder ] && name="build cache"
  out=$(p 2>&1); rc=$?
  check "a failed $step prune warns, the other steps run, prune exits non-zero" '[ $rc -ne 0 ] && [[ $out == *"prune: warning, the $name prune failed"* ]] && [ "$(grep -c " prune -f" "$ds/calls")" -eq 2 ] && [[ $out == *"prune: containers removed: 0"* ]] && [ "$(grep -cE "^Total( reclaimed space)?:" <<<"$out")" -eq 1 ]'
done
rm -f "$ds/prune-fails"
reset; rm -f "$ds/networks"
out=$(p 2>&1); rc=$?
check "prune without docker fails, says why and runs no step" '[ $rc -ne 0 ] && [[ $out == *"prune: docker is not reachable"* ]] && [ "$(cat "$ds/calls")" = "docker info" ]'
reset other_default
out=$(p WATCHTOWER_RUN=1 2>&1); rc=$?
check "prune with the run marker fails, says why and makes no docker call" '[ $rc -ne 0 ] && [[ $out == *"prune: not run, WATCHTOWER_RUN is set"* ]] && [ ! -s "$ds/calls" ]'


[ "$fails" -eq 0 ] || { echo "$fails checks failed"; exit 1; }
