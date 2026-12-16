#!/usr/bin/env bash
# Install the oracle's pinned SCIP tools into ORACLE_TOOLS (idempotent):
#   scip-typescript and scip-python (npm, with the TypeScript the oracle loads) as $ORACLE_TOOLS/npm-<hash>, one tree
#   per docker/package-lock.json (lib/npm-tree.ts), the scip CLI (sourcegraph/scip release, sha256-checked) as
#   $ORACLE_TOOLS/scip, and scip-go, at pins.env's versions (go install, when `go` is on PATH) as
#   $ORACLE_TOOLS/scip-go. scip-java runs from its Docker image.
# Usage: tools/setup-oracle-tools.sh      Env: ORACLE_TOOLS (default: lib/config.ts tools)
set -euo pipefail
qa=$(cd "$(dirname "$0")/.." && pwd)
tools=$(node "$qa/lib/config.ts" tools)
# absolute before the cd below: a relative ORACLE_TOOLS names the directory from where setup was started
mkdir -p "$tools"; tools=$(cd "$tools" && pwd)
# What a stop leaves behind: nothing of its own. On a normal exit, an error or SIGTERM, SIGINT or SIGHUP, npm ci (when
# running) is stopped and waited for, then the temporary directories go; SIGKILL leaves them (out of scope, #173).
npm_tmp='' dl_tmp='' npm_pid=''
cleanup() {
  if [ -n "$npm_pid" ]; then kill "$npm_pid" 2>/dev/null || true; wait "$npm_pid" 2>/dev/null || true; fi
  if [ -n "$npm_tmp" ]; then rm -rf "$npm_tmp"; fi
  if [ -n "$dl_tmp" ]; then rm -rf "$dl_tmp"; fi
}
trap cleanup EXIT
trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
# The same pins the Docker reproduction uses (pins.env; docker/package-lock.json locks the npm tools).
# read one by one: nothing in pins.env is sourced
pin() { "$qa/tools/pins-args" --get "$1"; }
SCIP_LINUX_AMD64_SHA256=$(pin SCIP_SHA256)
TS=$(pin SCIP_TYPESCRIPT_VERSION)
PY=$(pin SCIP_PYTHON_VERSION)
SCIP=$(pin SCIP_VERSION)
GO=$(pin SCIP_GO_VERSION)
cd "$tools"
# The locked tree, not whatever the registry resolves today: local scores match the reproduction's. Each lock gets
# its own tree, named for the hash of this checkout's docker/package.json and docker/package-lock.json, so worktrees
# on different locks never reinstall over each other, and a lock change that moves no pin still installs (#173).
# Nothing deletes or writes into a tree that exists: npm ci runs in a fresh directory, published by one rename. An
# older $ORACLE_TOOLS/node_modules is left in place, unused.
tree=$(node "$qa/lib/npm-tree.ts" --lock)
have() { node -e 'try { console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1] + "/node_modules/@sourcegraph/" + process.argv[2] + "/package.json", "utf8")).version) } catch { console.log("") }' "$1" "$2"; }
pinned() {
  local ts py; ts=$(have "$1" scip-typescript) py=$(have "$1" scip-python)
  [ "$ts" = "$TS" ] && [ "$py" = "$PY" ] && return
  if [ -z "$ts" ] && [ -z "$py" ]; then
    echo "setup-oracle-tools: $2 is not an install (neither scip-typescript nor scip-python is in it); nothing is written there: remove it by hand" >&2
    exit 1
  fi
  echo "setup-oracle-tools: the lock and the pins disagree: $2 holds scip-typescript ${ts:-(none)} and scip-python ${py:-(none)}; pins.env pins $TS and $PY" >&2
  exit 1
}
if [ -e "$tree" ]; then
  pinned "$tree" "$tools/$tree (docker/package-lock.json)"
else
  npm_tmp=$(mktemp -d "$tools/.npm-tmp.XXXXXX")
  cp "$qa/docker/package.json" "$qa/docker/package-lock.json" "$npm_tmp/"
  # in the background and waited for, so a SIGTERM reaches the trap at once, which stops npm ci
  (cd "$npm_tmp" && exec npm ci --ignore-scripts --no-audit --no-fund) & npm_pid=$!
  wait "$npm_pid"; npm_pid=''
  pinned "$npm_tmp" "docker/package-lock.json"
  # rename(2) publishes the whole tree or nothing (Node's, since `mv` into an existing directory nests the copy inside
  # it, and `mv -T` is GNU only). A name that exists already (another setup's tree, or anything else) is checked as
  # an existing tree, never renamed over: rename(2) would replace an empty directory. One that appears between that
  # check and the rename fails it (ENOTEMPTY or EEXIST) and is checked the same way. This copy is then removed.
  published=present
  [ -e "$tree" ] || published=$(node -e 'try { require("node:fs").renameSync(process.argv[1], process.argv[2]); console.log("published") } catch (e) { if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e; console.log("present") }' "$npm_tmp" "$tools/$tree")
  if [ "$published" = present ]; then
    pinned "$tree" "$tools/$tree (docker/package-lock.json)"
    echo "setup-oracle-tools: $tools/$tree was installed meanwhile; keeping it" >&2
  fi
  [ -e "$npm_tmp" ] || npm_tmp=''
fi
# Version checks read the output into a variable: `cmd | grep -q` under pipefail can fail on SIGPIPE.
if [[ "$(./scip --version 2>/dev/null || true)" != *"$SCIP"* ]]; then
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) asset=scip-darwin-arm64 ;; Darwin-x86_64) asset=scip-darwin-amd64 ;;
    Linux-x86_64) asset=scip-linux-amd64 ;; Linux-aarch64) asset=scip-linux-arm64 ;;
    *) echo "no scip release for $(uname -sm)" >&2; exit 1 ;;
  esac
  dl_tmp=$(mktemp -d -p "${TMPDIR:-/tmp}" scip-dl.XXXXXX)
  base=https://github.com/sourcegraph/scip/releases/download/$SCIP
  curl -fsSL --retry 3 --max-time 300 -o "$dl_tmp/$asset.tar.gz" "$base/$asset.tar.gz"
  if [ "$asset" = scip-linux-amd64 ]; then want=$SCIP_LINUX_AMD64_SHA256
  else
    # No pinned checksum for this platform: the release's own .sha256 only proves the download is intact.
    echo "setup-oracle-tools: no pinned checksum for $asset; verifying against the release's .sha256" >&2
    curl -fsSL --retry 3 --max-time 60 -o "$dl_tmp/sum" "$base/$asset.tar.gz.sha256"
    want=$(awk '{print $1}' "$dl_tmp/sum")
  fi
  got=$( (command -v sha256sum >/dev/null && sha256sum "$dl_tmp/$asset.tar.gz" || shasum -a 256 "$dl_tmp/$asset.tar.gz") | awk '{print $1}')
  [ "$want" = "$got" ] || { echo "scip checksum mismatch: $got != $want" >&2; exit 1; }
  tar -xzf "$dl_tmp/$asset.tar.gz" -C "$dl_tmp"
  install -m 0755 "$(find "$dl_tmp" -type f -name scip | head -1)" "$tools/scip"
fi
if command -v go >/dev/null && [[ "$(./scip-go --version 2>/dev/null || true)" != *"${GO#v}"* ]]; then
  GOBIN=$tools GOFLAGS=-mod=mod go install "github.com/scip-code/scip-go/cmd/scip-go@$GO"
fi
go_ver=$( [ -x ./scip-go ] && ./scip-go --version 2>&1 | head -1 || echo 'scip-go: not installed (no go)')
echo "tools ok: scip-typescript $(have "$tree" scip-typescript), scip-python $(have "$tree" scip-python) ($tree), $(./scip --version | head -1), $go_ver"
