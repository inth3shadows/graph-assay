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
#   tools/ci-sandbox.sh --stop
#       Remove every sandbox container (they carry the label graph-assay.ci-sandbox) and fail unless none is left.
#       A step that times out or is cancelled kills the docker client, not the container: run this before a --take.
#   tools/ci-sandbox.sh --take ROOT REL DST
#       Copy what a sandbox wrote under ROOT (a directory the host made and mounted) at REL out to DST: regular files
#       only, each under 50 MB, never through a symlink (one could point at a host file the upload would then read):
#       REL is refused if any of its components is a symlink, and inside a directory only regular files are copied.
#       REL may be a file (DST is then a file) or a directory. Refused while a sandbox container runs: it could swap a
#       directory for a symlink between the listing and the copy.
#   tools/ci-sandbox.sh --probe
#       Check the limits from inside an offline sandbox, on the runner itself; exits 1 naming any that does not hold.
# Env: CI_SANDBOX_IMAGE (default graph-assay-ci-sandbox:1, built from docker/ci-sandbox.Dockerfile: the Docker
# reproduction's Node, Python and Go at pins.env's digests).
set -euo pipefail
LABEL=graph-assay.ci-sandbox

if [ "${1:-}" = --stop ]; then
  docker ps -aq --filter "label=$LABEL" | xargs -r docker rm -f > /dev/null
  left=$(docker ps -aq --filter "label=$LABEL")
  [ -z "$left" ] || { echo "ci-sandbox: sandbox containers still present after removal: $left" >&2; exit 1; }
  exit 0
fi

if [ "${1:-}" = --take ]; then
  [ $# -eq 4 ] || { echo "usage: $0 --take ROOT REL DST" >&2; exit 2; }
  root=$2 rel=$3 dst=$4 max=$((50 * 1000 * 1000))
  # first: once no sandbox runs, nothing can start one (code under test has no docker socket), so the walk below
  # and the copy see a tree nothing else changes. With no docker there is no sandbox to race; a docker that is
  # there must answer, and list none running.
  if command -v docker > /dev/null; then
    running=$(docker ps -q --filter "label=$LABEL") || { echo "ci-sandbox: not taken: docker ps failed, so a sandbox may still run" >&2; exit 1; }
    [ -z "$running" ] || { echo "ci-sandbox: not taken: a sandbox container is still running ($running); run --stop first" >&2; exit 1; }
  fi
  [ -d "$root" ] && [ ! -L "$root" ] || { echo "ci-sandbox: not taken: $root is not a directory" >&2; exit 1; }
  src=$(cd "$root" && pwd -P)
  [ -n "$rel" ] || { echo "ci-sandbox: not taken: REL is empty" >&2; exit 2; }
  IFS=/ read -ra parts <<< "$rel"
  for c in "${parts[@]}"; do
    case $c in ''|.|..) echo "ci-sandbox: not taken: REL must be relative, without . or .. ($rel)" >&2; exit 2 ;; esac
    src=$src/$c
    [ ! -L "$src" ] || { echo "ci-sandbox: not taken: $rel goes through a symlink ($c)" >&2; exit 1; }
  done
  size() { wc -c < "$1" | tr -d ' '; }
  if [ -d "$src" ] && [ ! -L "$src" ]; then
    mkdir -p "$dst"
    # find without -L lists symlinks as type l and does not descend into a symlinked directory. ${f%/*} keeps a
    # trailing newline in a directory name, which $(dirname) would strip.
    (cd "$src" && find . -type f -print0) | while IFS= read -r -d '' f; do
      [ "$(size "$src/$f")" -lt "$max" ] || { echo "ci-sandbox: skipped $f (50 MB or more)" >&2; continue; }
      mkdir -p -- "$dst/${f%/*}" && cp -P -- "$src/$f" "$dst/$f"
    done
  elif [ -f "$src" ] && [ ! -L "$src" ] && [ "$(size "$src")" -lt "$max" ]; then
    mkdir -p -- "$(dirname -- "$dst")" && cp -P -- "$src" "$dst"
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
      real=$(realpath "$host") home=$(realpath "$HOME")
      refuse() { echo "ci-sandbox: refusing to mount $host ($real): $1" >&2; exit 2; }
      case $real in /run|/run/*|/var/run|/var/run/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/etc|/etc/*|/private/etc|/private/etc/*|/var/lib/docker|/var/lib/docker/*)
        refuse 'a system directory' ;; esac
      # the root, home, and every directory between them
      [ "$real" != / ] || refuse 'the root directory'
      case $home/ in "$real"/*) refuse 'home or a directory above it' ;; esac
      # on a runner, only a directory made for this job under RUNNER_TEMP (not the runner's own _* directories, which
      # hold the files GITHUB_ENV and GITHUB_PATH name), or the oracle tools (lib/config.ts's path)
      if [ -n "${RUNNER_TEMP:-}" ]; then
        rt=$(realpath "$RUNNER_TEMP")
        if ! tools=$(node lib/config.ts tools) || ! tools=$(realpath -m "$tools"); then refuse 'the oracle tools path is unknown'; fi
        case $real in "$rt"/_*) refuse "the runner's own directory" ;;
          "$rt"/?*|"$tools") ;;
          *) refuse 'not a directory under RUNNER_TEMP' ;; esac
      fi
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

# --init: a tini PID 1 passes SIGTERM on (a bash PID 1 ignores it); the label lets --stop find what a killed client left.
# Memory (85% of the host's, no swap beyond it) and process limits keep a runaway index or a fork bomb from taking the
# runner agent down with it, which would lose the always-run collect and upload steps.
mem=$(awk '/^MemTotal:/ { printf "%dk", $2 * 0.85 }' /proc/meminfo)
[ -n "$mem" ] || { echo "ci-sandbox: cannot read the host's memory size" >&2; exit 2; }
exec docker run --rm --init --label "$LABEL" --memory "$mem" --memory-swap "$mem" --pids-limit 8192 \
  --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges "${net[@]}" \
  -e HOME=/tmp/home -e GRAPH_ASSAY_ISOLATION=none -e GRAPH_ASSAY_INDEX_ISOLATION=none "${envs[@]}" \
  -v "$PWD:/ga:ro" "${mounts[@]}" -w /ga \
  "$image" bash -eo pipefail -c "mkdir -p \"\$HOME\"; $script" ci-sandbox "$@"
