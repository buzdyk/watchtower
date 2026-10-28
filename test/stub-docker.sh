#!/bin/sh
# A stand-in for docker. The first argument is the state dir of the test:
#   networks    the network names, one for each line. Without the file, docker is not reachable.
#   ps/<name>   the container ids on the network <name>.
#   rm-fails    the network names that network rm does not remove.
#   created/<name> the creation time of the network <name>, in Unix seconds. Without it, 0.
#   inspect-fails  the network names that network inspect fails on.
#   prune-fails the objects (container, volume, builder) that prune fails on.
# It writes each call to the calls file of the state dir.
dir=$1; shift
echo "docker $*" >> "$dir/calls"
unreachable() { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$1 $2" in
  "network ls") [ -e "$dir/networks" ] || unreachable; cat "$dir/networks" ;;
  "ps -aq")
    [ -e "$dir/networks" ] || unreachable
    net=${4#network=}; cat "$dir/ps/$net" 2>/dev/null || true ;;
  "network inspect")
    [ -e "$dir/networks" ] || unreachable
    net=$5; grep -qx "$net" "$dir/inspect-fails" 2>/dev/null && { echo "error: inspect failed" >&2; exit 1; }
    grep -qx "$net" "$dir/networks" || { echo "error: no such network: $net" >&2; exit 1; }
    cat "$dir/created/$net" 2>/dev/null || echo 0 ;;
  "network rm")
    if grep -qx "$3" "$dir/rm-fails" 2>/dev/null; then echo "error: network $3 is in use" >&2; exit 1; fi
    grep -vx "$3" "$dir/networks" > "$dir/networks.new"; mv "$dir/networks.new" "$dir/networks" ;;
  "info "*) [ -e "$dir/networks" ] || unreachable ;;
  "container prune"|"volume prune"|"builder prune")
    [ -e "$dir/networks" ] || unreachable
    grep -qx "$1" "$dir/prune-fails" 2>/dev/null && { echo "error: $1 prune failed" >&2; exit 1; }
    # As the real docker: builder prune prints "Total:", the other prunes "Total reclaimed space:".
    if [ "$1" = builder ]; then printf 'Total:\t1.5GB (%s)\n' "$1"; else echo "Total reclaimed space: 1.5GB ($1)"; fi ;;
  compose*) [ -e "$dir/networks" ] || unreachable ;;
esac
