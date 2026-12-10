#!/usr/bin/env bash
# The CI sandbox (#199): run a script in a container that can't reach the runner. On GitHub's runners bwrap and
# `unshare -rn` are blocked, and the runner user has passwordless sudo, so code under test that runs on the host is
# root on the VM (it could read the job's tokens from the runner process or rewrite later steps). In here it has no
# capabilities, no new privileges (setuid does nothing), no docker socket, no runner environment, the checkout
# read-only at /ga, and only the directories it is given. The container is the isolation, so lib/sandbox.ts and
# oracle/sandboxed.ts are told so (GRAPH_ASSAY_ISOLATION=none, GRAPH_ASSAY_INDEX_ISOLATION=none) instead of probing.
#
# Usage:
#   tools/ci-sandbox.sh [--offline] [--ro HOST:DIR]... [--rw HOST:DIR]... [--env NAME]... -- SCRIPT [ARG...]
#       Run SCRIPT with bash -eo pipefail in the container, from /ga; ARGs are $1... --offline: no network.
#       --env NAME passes the host's value of NAME (only the names listed).
#   tools/ci-sandbox.sh --take SRC DST
#       Copy what a sandbox wrote out to DST: regular files only (no symlinks, which could point at a host file the
#       upload would then read), each under 50 MB. SRC may be a file (DST is then a file) or a directory.
#   tools/ci-sandbox.sh --probe
#       Check the limits from inside an offline sandbox, on the runner itself; exits 1 naming any that does not hold.
# Env: CI_SANDBOX_IMAGE (default graph-assay-ci-sandbox:1, built from docker/ci-sandbox.Dockerfile: the Docker
# reproduction's Node, Python and Go at pins.env's digests).
set -euo pipefail

if [ "${1:-}" = --take ]; then
  [ $# -eq 3 ] || { echo "usage: $0 --take SRC DST" >&2; exit 2; }
  src=$2 dst=$3 max=$((50 * 1000 * 1000))
  if [ -d "$src" ] && [ ! -L "$src" ]; then
    mkdir -p "$dst"
    # find without -L lists symlinks as type l and does not descend into a symlinked directory
    (cd "$src" && find . -type f -print0) | while IFS= read -r -d '' f; do
      [ "$(stat -c %s "$src/$f")" -lt "$max" ] || { echo "ci-sandbox: skipped $f (50 MB or more)" >&2; continue; }
      mkdir -p "$dst/$(dirname "$f")" && cp -P "$src/$f" "$dst/$f"
    done
  elif [ -f "$src" ] && [ ! -L "$src" ] && [ "$(stat -c %s "$src")" -lt "$max" ]; then
    mkdir -p "$(dirname "$dst")" && cp -P "$src" "$dst"
  else
    echo "ci-sandbox: not taken: $src (missing, a symlink, not a regular file, or 50 MB or more)" >&2; exit 1
  fi
  exit 0
fi

image=${CI_SANDBOX_IMAGE:-graph-assay-ci-sandbox:1}
net=() mounts=() envs=()
probe=0
while [ $# -gt 0 ]; do
  case $1 in
    --offline) net=(--network none); shift ;;
    --probe) probe=1 net=(--network none); shift ;;
    --ro|--rw)
      [ $# -ge 2 ] && [[ "$2" == /*:/* ]] || { echo "ci-sandbox: $1 takes HOST:DIR (both absolute)" >&2; exit 2; }
      host=${2%%:*}
      [ -d "$host" ] || { echo "ci-sandbox: $host is not a directory" >&2; exit 2; }
      case $(realpath "$host") in /|/run|/run/*|/var/run|/var/run/*|/proc*|/sys*|/dev*|/etc|/etc/*|"$HOME")
        echo "ci-sandbox: refusing to mount $host" >&2; exit 2 ;; esac
      if [ "$1" = --ro ]; then mounts+=(-v "$2:ro"); else mounts+=(-v "$2"); fi; shift 2 ;;
    --env) [ $# -ge 2 ] && [[ "$2" =~ ^[A-Z_][A-Z0-9_]*$ ]] || { echo "ci-sandbox: --env takes a NAME" >&2; exit 2; }
      envs+=(-e "$2=${!2-}"); shift 2 ;;
    --) shift; break ;;
    *) echo "ci-sandbox: unknown option $1 (see the usage in $0)" >&2; exit 2 ;;
  esac
done

if [ "$probe" = 1 ]; then
  set -- 'bad=()
s=$(cat /proc/self/status)
grep -qE "^NoNewPrivs:[[:space:]]+1$" <<<"$s" || bad+=("no_new_privs is not set")
grep -qE "^CapEff:[[:space:]]+0{16}$" <<<"$s" || bad+=("effective capabilities: $(grep ^CapEff <<<"$s")")
for f in /var/run/docker.sock /run/docker.sock; do [ ! -e "$f" ] || bad+=("$f is visible"); done
leaked=$(env | grep -oE "^(ACTIONS_[A-Z_]*|GITHUB_[A-Z_]*|RUNNER_[A-Z_]*)=" | tr -d = | tr "\n" " " || true)
[ -z "$leaked" ] || bad+=("runner variables: $leaked")
[ ! -e /home/runner ] || bad+=("/home/runner is visible")
! touch /ga/.ci-sandbox-probe 2>/dev/null || bad+=("the checkout is writable")
! getent hosts github.com >/dev/null 2>&1 || bad+=("network reachable while offline")
[ "$(id -u)" != 0 ] || bad+=("runs as root")
if [ ${#bad[@]} -gt 0 ]; then printf "ci-sandbox probe FAILED: %s\n" "${bad[@]}" >&2; exit 1; fi
echo "ci-sandbox probe ok: no_new_privs, no capabilities, no docker socket, no runner variables or home, checkout read-only, offline, uid $(id -u)"'
fi
[ $# -ge 1 ] || { echo "ci-sandbox: no script given" >&2; exit 2; }
script=$1; shift

exec docker run --rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges "${net[@]}" \
  -e HOME=/tmp/home -e GRAPH_ASSAY_ISOLATION=none -e GRAPH_ASSAY_INDEX_ISOLATION=none "${envs[@]}" \
  -v "$PWD:/ga:ro" "${mounts[@]}" -w /ga \
  "$image" bash -eo pipefail -c "mkdir -p \"\$HOME\"; $script" ci-sandbox "$@"
