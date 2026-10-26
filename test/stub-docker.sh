#!/bin/sh
# A stand-in for docker. The first argument is the state dir of the test:
#   networks    the network names, one for each line. Without the file, docker is not reachable.
#   ps/<name>   the container ids on the network <name>.
#   rm-fails    the network names that network rm does not remove.
# It writes each call to the calls file of the state dir.
dir=$1; shift
echo "docker $*" >> "$dir/calls"
unreachable() { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$1 $2" in
  "network ls") [ -e "$dir/networks" ] || unreachable; cat "$dir/networks" ;;
  "ps -aq")
    [ -e "$dir/networks" ] || unreachable
    net=${4#network=}; cat "$dir/ps/$net" 2>/dev/null || true ;;
  "network rm")
    if grep -qx "$3" "$dir/rm-fails" 2>/dev/null; then echo "error: network $3 is in use" >&2; exit 1; fi
    grep -vx "$3" "$dir/networks" > "$dir/networks.new"; mv "$dir/networks.new" "$dir/networks" ;;
  compose*) [ -e "$dir/networks" ] || unreachable ;;
esac
