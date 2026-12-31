#!/usr/bin/env bash
# shellcheck disable=SC2034,SC2154  # set or used by the script that sources this
# The life of the container that builds and indexes a repository: sourced by oracle/scip-java.sh and oracle/scip-rust.sh.
# - It ends by itself: its first process ends within a second of the first process that the kernel ends for memory, or
#   that the limit on processes keeps from starting, and after six hours. A build can neither stop that process nor
#   change it, because it runs as another user.
# - Nothing of it is left when the script ends, also when one of the signals below ends the script, at any moment. The
#   script then ends by that signal, not with an exit code: a caller's loop goes on after an exit code. (Not after QUIT:
#   bash ignores that one for itself.)
# - Nothing in it can write to a disk: every folder that takes a file is in memory, and memory is the one limit for files
#   and processes together. A folder with a size of its own would be full first, and that is an error that a build can
#   hide; when memory is used up the kernel ends a process, and counts it.
# The script that sources this sets first: `refuse <reason>`, which prints it and exits 1; $mib, the memory limit in MiB;
# $room, what to say when that was too little.
# It may set again: `tidy`, which removes the script's own files at the end. It may add to $volumes, before it makes one.
# Everything that waits for Docker is `... & wait $!`, because a signal ends a `wait` at once and a program in front only
# when it ends, and a build can keep a program that reads its files waiting. bash 3.2 (macOS) runs this too.
me=$(id -u):$(id -g)      # the build's user, in the container too
other=65534; [ "$(id -u)" != "$other" ] || other=65533
other=$other:$other       # a user that is not the build's
own="uid=$(id -u),gid=$(id -g),mode=755"   # of a folder that is the build's
box='' names=() volumes=() dir='' sig='' fetching='' main=''
# PIPE: whoever reads what the script prints has ended. One that is not here has no clean-up, or one of a minute: what a
# broken program gets (SEGV and the like), PWR, IO, STKFLT, the real-time signals, and KILL.
signals='INT TERM HUP PIPE QUIT ALRM USR1 USR2 ABRT XCPU XFSZ VTALRM PROF'
# apport (Ubuntu's crash handler) writes the memory of a crashed program to the host's disk when it takes it for one of
# the host's, which it does for all in system.slice, where Docker puts containers.
confined=(--cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --memory "${mib}m" --memory-swap "${mib}m" --oom-score-adj 1000
  --read-only --log-driver none --ulimit core=1 --cgroup-parent graph-assay.slice)
# in_memory <folder> <options>: the options for a folder in memory. Its size is one that the limit is always reached before.
in_memory() { printf -- '--tmpfs=%s:size=%sm,nr_inodes=0,%s' "$1" $((mib * 64)) "$2"; }
tidy() { :; }
plain() { LC_ALL=C tr -cd '\11\12\40-\176' >&2; }   # what a container printed is data

# Removes what is Docker's. A client that is still starting its container makes one that is not there yet: so again until
# each client has ended, and once more, because a client can also end before its container.
clean() {
  trap '' $signals
  gone() { local n; for n in ${names[@]+"${names[@]}"}; do docker rm -f "$n"; done; }
  local c; SECONDS=0   # a client that never ends keeps this for ten minutes, not for ever
  for c in $clients; do while [ "$SECONDS" -lt 600 ] && kill -0 "$c"; do [ -z "$fetching" ] || kill -- "-$c"; gone; sleep 0.1; done; done
  gone
  # a container that is being removed still holds its volume, for half a minute when the machine is busy
  local v; for v in ${volumes[@]+"${volumes[@]}"}; do while ! docker volume rm "$v" && docker volume inspect "$v" && [ "$SECONDS" -lt 600 ]; do sleep 0.1; done; done
  exit 0
}
files() { trap '' $signals; tidy; [ -z "$dir" ] || rm -rf "${dir:?}"; exit 0; }
on_exit() {
  [ "${BASHPID:-$$}" = $$ ] || return 0   # a program that is just being started is a copy of this script, with its traps, for a moment
  # From here on a signal is only noted, for the last line. One that comes before that ends in on_signal, which runs
  # this function again, from its start.
  # shellcheck disable=SC2064
  for s in $signals; do trap "sig=\${sig:-$s}" "$s"; done
  set +e
  local clients='' c cleaner='' i
  [ ! -d "$dir" ] || { jobs -p > "$dir/clients"; while read -r c; do clients="$clients $c"; done < "$dir/clients"; }   # `$( )` is a process that a signal can end
  for ((i = 600; i > 0; i--)); do   # a busy Docker gets a minute, but after a signal someone waits: 8 s from there
    [ -z "$sig" ] || [ "$i" -le 80 ] || i=80
    # a signal to the whole group can end it before its first line: then again
    if [ -z "$cleaner" ]; then clean > /dev/null 2>&1 & cleaner=$!; fi
    kill -0 "$cleaner" 2>/dev/null || { wait "$cleaner" && cleaner=ended && break; cleaner=''; }
    sleep 0.1
  done
  [ "$cleaner" = ended ] || echo "Docker was not done in time; it may still hold these containers and volumes: ${names[*]-} ${volumes[*]-}" >&2
  (files) || (files) || (files)
  trap - EXIT $signals
  [ -z "$sig" ] || kill -s "$sig" $$
}
on_signal() { sig=$1; on_exit; exit 1; }   # by the signal, unless the caller has it ignored, or bash itself: QUIT, always
# EXIT last: a signal that has no trap yet would run on_exit with bash already ending by it, and each `wait` in there would fail
# shellcheck disable=SC2064
for s in $signals; do trap "on_signal $s" "$s"; done
trap on_exit EXIT
# not by mktemp: a signal can end it after it made the folder and before it says the name
dir=$(cd "${TMPDIR:-/tmp}" && pwd -P)/graph-assay.$$.$RANDOM$RANDOM || refuse "no temporary folder"
mkdir -m 700 "$dir" || { dir=''; refuse "no temporary folder"; }

# get_image <image> <the command that gets it, if it is not there>: in a process group of its own, which a signal ends
get_image() {
  local rc=0 image=$1; shift
  fetching=1; set -m; { docker image inspect "$image" > /dev/null 2>&1 || "$@" > /dev/null 2> "$dir/docker"; } & set +m
  wait $! || rc=$?; fetching=
  [ "$rc" -eq 0 ] || { tail -n 5 "$dir/docker" | plain; refuse "its image is not there: Docker's last lines are above"; }
}

# start_box <docker run's options> <image>: starts it in the background and checks that it has the memory limit
start_box() {
  local first='PATH=/usr/bin:/bin; n=0; while [ $n -lt 21600 ]; do
    while read -r k v; do [ "$k" != oom_kill ] || [ "$v" = 0 ] || exit 9; done < /sys/fs/cgroup/memory.events
    while read -r k v; do [ "$k" != max ] || [ "$v" = 0 ] || exit 7; done < /sys/fs/cgroup/pids.events
    sleep 1; n=$((n + 1)); done; exit 8'
  box=${dir##*/}; names+=("$box")   # known before it is there
  # in a process group of its own, so that Ctrl-C does not reach it: what it asks Docker for is there to be removed
  set -m; docker run --rm --init --name "$box" --user "$other" "${confined[@]}" "$(in_memory /tmp mode=1777,exec)" "$(in_memory /dev/shm mode=1777,exec)" \
    --entrypoint /bin/sh "$@" -c "$first" > /dev/null 2> "$dir/docker" & set +m
  main=$!
  until docker exec "$box" true > /dev/null 2>&1 & wait $!; do kill -0 "$main" 2>/dev/null || stopped; sleep 0.1; done
  # Docker can leave a limit out with no more than a warning
  look cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max > "$dir/limits" 2>&1 & wait $! || stopped
  [ "$(tr '\n' ' ' < "$dir/limits")" = "$((mib * 1048576)) 0 " ] || refuse "its container does not have the memory limit that was asked for (${mib}m)"
}

# as that other user, and with the image's own programs: a folder on the image's PATH can be one that the build writes to
look() { docker exec -e PATH=/usr/bin:/bin -w / --user "$other" "$box" "$@"; }

# why the container ended: its first process says so
stopped() {
  local rc=0 i
  # a step in it ends earlier than its client, which waits until the container's memory is given back: seconds, for a full one
  for ((i = 0; i < 300; i++)); do kill -0 "$main" 2>/dev/null || break; sleep 0.1; done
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
