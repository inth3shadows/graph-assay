#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2154  # set or used by the script that sources this
# The life of the container that builds and indexes a repository: sourced by oracle/scip-java.sh and oracle/scip-rust.sh.
# - It ends by itself: its first process ends within a second of the first process that the kernel ends for memory, or
#   that the limit on processes keeps from starting, and after six hours. A build can neither stop that process nor
#   change it, because it runs as another user.
# - Nothing of it is left when the script ends, also when a signal ends the script, at any moment. The script then ends
#   by that signal, not with an exit code: a caller's loop goes on after an exit code.
# The script that sources this sets first: `refuse <reason>`, which prints it and exits 1; $mem, the memory limit as
# docker's --memory takes it, and $mib, the same in MiB; $room, what to say when that was too little.
# It may set again: `tidy`, which removes the script's own files at the end.
# Everything that waits for Docker is `... & wait $!`, because a signal ends a `wait` at once and a program in front only
# when it ends, and a build can keep a program that reads its files waiting. bash 3.2 (macOS) runs this too.
me=$(id -u):$(id -g)      # the build's user, in the container too
other=65534; [ "$(id -u)" != "$other" ] || other=65533
other=$other:$other       # a user that is not the build's
box='' names=() dir='' sig='' fetching='' main=''
tidy() { :; }
plain() { LC_ALL=C tr -cd '\11\12\40-\176' >&2; }   # what a container printed is data

on_signal() { trap '' INT TERM HUP; sig=$1; exit 1; }   # further signals first: a second one would skip the clean-up
on_exit() {
  trap '' INT TERM HUP
  local clients cleaner i
  clients=$(jobs -p)
  [ -z "$fetching" ] || kill -- "-$fetching" 2>/dev/null || true
  # A client that is still starting its container makes one that is not there yet: so again until each client has ended,
  # and once more, because a client can also end before its container.
  (
    gone() { local n; for n in ${names[@]+"${names[@]}"}; do docker rm -f "$n" || true; done; }
    for c in $clients; do while kill -0 "$c"; do gone; sleep 0.1; done; done
    gone
  ) > /dev/null 2>&1 & cleaner=$!
  for ((i = 0; i < 80; i++)); do kill -0 "$cleaner" 2>/dev/null || break; sleep 0.1; done
  ! kill -0 "$cleaner" 2>/dev/null || echo "Docker does not answer; it may still hold these containers: ${names[*]-}" >&2
  tidy
  [ -z "$dir" ] || rm -rf "${dir:?}"
  [ -z "$sig" ] || { trap - "$sig"; kill -s "$sig" $$; }
}
trap on_exit EXIT; trap 'on_signal INT' INT; trap 'on_signal TERM' TERM; trap 'on_signal HUP' HUP
dir=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/graph-assay.XXXXXX") || refuse "no temporary folder"

# get_image <image> <the command that gets it>: a step of its own, whose client a signal ends
get_image() {
  local rc=0 image=$1; shift
  docker image inspect "$image" > /dev/null 2>&1 & wait $! && return
  set -m; "$@" > /dev/null 2> "$dir/docker" & set +m
  fetching=$!; wait "$fetching" || rc=$?; fetching=
  [ "$rc" -eq 0 ] || { tail -n 5 "$dir/docker" | plain; refuse "its image is not there: Docker's last lines are above"; }
}

# start_box <docker run's options> <image>: starts it in the background and checks that it has the limits
start_box() {
  local first='n=0; while [ $n -lt 21600 ]; do
    while read -r k v; do [ "$k" != oom_kill ] || [ "$v" = 0 ] || exit 9; done < /sys/fs/cgroup/memory.events
    while read -r k v; do [ "$k" != max ] || [ "$v" = 0 ] || exit 7; done < /sys/fs/cgroup/pids.events
    sleep 1; n=$((n + 1)); done; exit 8'
  box=${dir##*/}; names+=("$box")   # known before it is there
  # in a process group of its own, so that Ctrl-C does not reach it: what it asks Docker for is there to be removed
  set -m; docker run --rm --init --name "$box" --user "$other" --memory "$mem" --memory-swap "$mem" --pids-limit 4096 \
    --cap-drop ALL --security-opt no-new-privileges --entrypoint sh "$@" -c "$first" > /dev/null 2> "$dir/docker" & set +m
  main=$!
  until docker exec "$box" true > /dev/null 2>&1 & wait $!; do kill -0 "$main" 2>/dev/null || stopped; sleep 0.1; done
  # Docker can leave a limit out with no more than a warning
  look cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max > "$dir/limits" 2>&1 & wait $! || stopped
  [ "$(tr '\n' ' ' < "$dir/limits")" = "$((mib * 1048576)) 0 " ] || refuse "its container does not have the memory limit that was asked for ($mem)"
}

look() { docker exec -w / --user "$other" "$box" "$@"; }

# why the container ended: its first process says so
stopped() {
  local rc=0 i
  for ((i = 0; i < 20; i++)); do kill -0 "$main" 2>/dev/null || break; sleep 0.1; done   # a step in it ends a little earlier
  ! kill -0 "$main" 2>/dev/null || refuse "its container does not say whether it reached a limit. $room"
  wait "$main" || rc=$?
  case $rc in
    9) refuse "a process ran out of memory. $room" ;;
    137) refuse "its container was ended, most likely because it ran out of memory. $room" ;;
    2|7) refuse "it reached the limit of 4096 processes" ;;
    8) refuse "it was not done after six hours" ;;
    *) tail -n 5 "$dir/docker" | plain; refuse "its container did not start, or was stopped from outside ($rc)" ;;
  esac
}

# After each step, and after a file was taken: the container's first process may be a second late.
within_limits() {
  look sh -c 'sed -n "s/^oom_kill //p" /sys/fs/cgroup/memory.events; sed -n "s/^max //p" /sys/fs/cgroup/pids.events' > "$dir/counts" 2>/dev/null & wait $! || stopped
  case $(tr '\n' ' ' < "$dir/counts") in
    '0 0 ') ;;
    '0 '[1-9]*) refuse "it reached the limit of 4096 processes" ;;
    [1-9]*' '[0-9]*) refuse "a process ran out of memory. $room" ;;
    *) stopped ;;
  esac
}
