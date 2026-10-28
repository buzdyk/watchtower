#!/bin/sh
# A stand-in for docker. The first argument is the state dir of the test:
#   networks    the network names, one for each line. Without the file, docker is not reachable.
#   ps/<name>   the container ids on the network <name>.
#   rm-fails    the network names that network rm does not remove.
#   created/<name> the creation time of the network <name>, in Unix seconds. Without it, 0.
#   inspect-fails  the network names that network inspect fails on.
#   prune-fails the objects (container, volume, builder) that prune fails on.
#   containers/<id> a container: "<status> <Created> <FinishedAt> /<name>" on one line.
#   ps-stale    the container ids that ps -aq --filter status=... lists whatever their status, as a
#               container that started after the ps.
#   container-fails the container calls (ps, inspect, rm) that fail. rm still removes the other ids.
# It writes each call to the calls file of the state dir.
dir=$1; shift
echo "docker $*" >> "$dir/calls"
unreachable() { echo "Cannot connect to the Docker daemon" >&2; exit 1; }
case "$1 $2" in
  "network ls") [ -e "$dir/networks" ] || unreachable; cat "$dir/networks" ;;
  "ps -aq")
    [ -e "$dir/networks" ] || unreachable
    case "$4" in
      network=*) cat "$dir/ps/${4#network=}" 2>/dev/null || true ;;
      *)
        grep -qx ps "$dir/container-fails" 2>/dev/null && { echo "error: ps failed" >&2; exit 1; }
        # The status filters of the call: --filter status=<s> ...
        statuses=$(printf '%s\n' "$@" | sed -n 's/^status=//p')
        for f in "$dir"/containers/*; do
          [ -e "$f" ] || continue
          id=${f##*/}
          if printf '%s\n' "$statuses" | grep -qx "$(cut -d' ' -f1 "$f")" || grep -qx "$id" "$dir/ps-stale" 2>/dev/null; then
            echo "$id"
          fi
        done ;;
    esac ;;
  "inspect -f")
    [ -e "$dir/networks" ] || unreachable
    grep -qx inspect "$dir/container-fails" 2>/dev/null && { echo "error: inspect failed" >&2; exit 1; }
    shift 3
    for id in "$@"; do
      [ -e "$dir/containers/$id" ] || { echo "error: no such object: $id" >&2; exit 1; }
      echo "$id $(cat "$dir/containers/$id")"
    done ;;
  "rm "*)
    [ -e "$dir/networks" ] || unreachable
    shift; rc=0
    for id in "$@"; do
      if grep -qx rm "$dir/container-fails" 2>/dev/null && [ "$id" = "$1" ]; then
        echo "error: cannot remove container $id" >&2; rc=1
      elif [ "$(cut -d' ' -f1 "$dir/containers/$id" 2>/dev/null)" = running ]; then
        echo "error: cannot remove container $id: container is running" >&2; rc=1
      elif [ -e "$dir/containers/$id" ]; then
        rm "$dir/containers/$id"; echo "$id"
      else
        echo "error: no such container: $id" >&2; rc=1
      fi
    done
    exit $rc ;;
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
    # As the real docker: container prune --filter until=<d> removes each container that is not
    # running and whose Created is more than <d> ago. Without the filter, it removes all of them.
    if [ "$1" = container ]; then
      until=$(printf '%s\n' "$@" | sed -n 's/^until=//p')
      case $until in
        *h) s=$(( ${until%h} * 3600 )) ;; *m) s=$(( ${until%m} * 60 )) ;; *s) s=${until%s} ;; *) s=${until:-0} ;;
      esac
      cutoff=$(( $(date +%s) - s ))
      for f in "$dir"/containers/*; do
        [ -e "$f" ] || continue
        read -r status created _ < "$f"
        [ "$status" = running ] && continue
        t=$(date -d "$created" +%s 2>/dev/null) || continue
        [ "$t" -lt "$cutoff" ] && rm "$f"
      done
    fi
    # As the real docker: builder prune prints "Total:", the other prunes "Total reclaimed space:".
    if [ "$1" = builder ]; then printf 'Total:\t1.5GB (%s)\n' "$1"; else echo "Total reclaimed space: 1.5GB ($1)"; fi ;;
  compose*) [ -e "$dir/networks" ] || unreachable ;;
esac
