#!/usr/bin/env bash
# SCIP-index a Rust repository with rust-analyzer, inside a pinned Docker image (docker/scip-rust.Dockerfile, built on
# first use). Indexing runs the repository's own code (build scripts and procedural macros), so it gets a container as
# your uid, with no network, no capabilities, no new privileges, bounded processes and memory (ORACLE_INDEX_MEMORY,
# default 16g), and nothing of the host to write to: the repository and the downloaded packages are read-only, and the
# work happens on a copy that goes away with the container.
# The packages are downloaded before that, in a container with network that runs none of the repository's code: cargo
# reads `.cargo/config.toml` from the directory it starts in, so it starts in `/`. Inside the repository it would run
# the repository's own `rustc-wrapper`. Each run has a package directory of its own, deleted after it.
# rust-analyzer exits 0 when a dependency, a build script or a macro is missing, and then answers less, or something
# else. So the repository is built before and after, rust-analyzer's own build is listened to (heard-cargo in the image),
# and oracle/rust-load.ts decides after each whether the index may be used.
# What comes out of the container is data: bounded in size here, and printed as plain text.
# No index is written, and the reason is printed (exit 1), when: root runs it; there is no Cargo.toml at the root, or no tracked
# Cargo.lock; a package cannot be downloaded; that check refuses the build; rust-analyzer would load the project from a
# rust-project.json; or the build changed a tracked file, so that the index would not match the source. Settled in #368; nothing scores these indexes yet (oracle/run.sh).
# Usage: scip-rust.sh <repo dir, with its own .git> <out.scip>
set -euo pipefail
[ $# -eq 2 ] || { sed -n '/^# Usage/p' "$0" >&2; exit 2; }
out=$2
rm -f -- "$out"   # an old index never stands for a refused repository
refuse() { echo "scip-rust.sh: no index: $*" >&2; exit 1; }
qa=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$1" && pwd) || refuse "no such folder"
mem=${ORACLE_INDEX_MEMORY:-16g}
[ "$(id -u)" != 0 ] || refuse "run it as an ordinary user: a build gets the caller's user, and for root its container is not closed enough"
[ -f "$repo/Cargo.toml" ] || refuse "no Cargo.toml at the repository's root"

sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-12; }
image=graph-assay-scip-rust:$(sha256 < "$qa/docker/scip-rust.Dockerfile")
# the sizes that docker's --memory takes, as oracle/sandboxed.ts reads them: 16g, 16GB, 1t
[[ $mem =~ ^([1-9][0-9]*)([mMgGtT])[bB]?$ ]] || refuse "ORACLE_INDEX_MEMORY takes a size such as 16g; got $mem"
mib=${BASH_REMATCH[1]}; case ${BASH_REMATCH[2]} in [gG]) mib=$((mib * 1024));; [tT]) mib=$((mib * 1048576));; esac
room="It had $mem of memory (ORACLE_INDEX_MEMORY raises it)" tmp=''
# shellcheck source=oracle/container.sh
. "$qa/oracle/container.sh"   # starts the container, ends it at the first limit it reaches, and removes it
tidy() { [ -z "$tmp" ] || rm -rf "${tmp:?}"; rm -f -- "$out.tmp"; }
get_image "$image" docker build -q --force-rm --platform linux/amd64 -t "$image" - < "$qa/docker/scip-rust.Dockerfile"

tmp=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/scip-rust.XXXXXX")
mkdir "$tmp/packages"

# The offline container.
start_box --platform linux/amd64 --network none -e CARGO_NET_OFFLINE=true -v "$repo":/src:ro -v "$tmp/packages":/packages:ro "$image"
copy=/work/repo at=/
# run a command in there; what it prints stays there, in /tmp/said
in_box() {
  local rc=0; docker exec -w "$at" --user "$me" "$box" sh -c 'exec nice -n 10 "$@" > /dev/null 2> /tmp/said' sh "$@" & wait $! || rc=$?
  within_limits; return "$rc"
}
take() { # <file in the container> <size limit> <file here>
  local rc=0; docker exec --user "$me" "$box" cat "$1" | head -c "$2" > "$3" & wait $! || rc=$?
  within_limits
  [ "$(wc -c < "$3")" -lt "$2" ] || refuse "$1 in the container has $2 bytes or more"
  [ "$rc" -eq 0 ] || refuse "$1 could not be read from the container"
}
said() { take /tmp/said 16777216 "$tmp/said"; tail -n 30 "$tmp/said" | plain; }

# git runs in there too, where the repository's own git settings can do no harm
in_box git -C /src ls-files --error-unmatch Cargo.lock || refuse "Cargo.lock is not tracked"

# none of the repository's code runs in this one, so it has no limit to watch, only a time
names+=("$box-get"); set -m
docker run --rm --init --name "$box-get" --platform linux/amd64 --user "$me" --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit 4096 --memory "$mem" --memory-swap "$mem" -v "$repo":/src:ro -v "$tmp/packages":/packages -w / "$image" \
  timeout 6h cargo fetch --quiet --locked --manifest-path /src/Cargo.toml 2>&1 | { head -c 65536; cat > /dev/null; } > "$tmp/get" & set +m
wait $! || { tail -n 30 "$tmp/get" | plain; refuse "its packages could not be downloaded"; }

in_box cp -a /src "$copy" || { said; refuse "it could not be copied"; }
at=$copy
# rust-analyzer goes on without the dependencies when this fails
in_box cargo metadata --locked --offline --format-version 1 || { said; refuse "cargo metadata failed"; }
judge() { # <a build's error output, in the container> <its exit code>
  take "$1" 16777216 "$tmp/said"
  node "$qa/oracle/rust-load.ts" "$tmp/said" "$2" 2>&1 | tail -n 30 | plain \
    || { tail -n 30 "$tmp/said" | plain; refuse "it did not build (above), so rust-analyzer would answer wrongly without a word"; }
}
builds() {
  local rc=0; in_box cargo check --quiet --workspace --all-targets --keep-going --locked --offline --message-format=json || rc=$?
  judge /tmp/said "$rc"
}
builds
in_box sh -c '[ ! -e rust-project.json ] && [ ! -e .rust-project.json ]' || refuse "rust-analyzer would read its rust-project.json instead of Cargo.toml"
in_box env CARGO=/usr/local/bin/heard-cargo rust-analyzer scip . --output /tmp/index.scip || { said; refuse "rust-analyzer failed"; }
# It ran the build scripts that were due again, and does not say when one failed. No build, or more than one, is no
# exit code, and refused.
take /tmp/heard.exit 100 "$tmp/exit"
judge /tmp/heard "$(cat "$tmp/exit")"
# Only tracked files are compared: the index's reader leaves the others out.
# shellcheck disable=SC2016
in_box sh -c 'sums() { cd "$1" && git -C /src ls-files -z | sed -z "s|^|./|" | xargs -0 sha256sum 2>&1; }
  sums /src > /tmp/before; sums "$1" > /tmp/after; [ -s /tmp/before ] && diff /tmp/before /tmp/after >&2' sh "$copy" \
  || { said; refuse "its build changed the files above, so the index does not match the source"; }
# rust-analyzer builds the build scripts and macros only: does the rest build with what they gave it? After the
# comparison, because this can run a script again, and that can put a changed file back.
builds

take /tmp/index.scip 2147483648 "$tmp/index.scip"
[ -s "$tmp/index.scip" ] || refuse "rust-analyzer wrote an empty index"
# the last step is a rename in one directory, so a full disk never leaves half an index there
{ mv "$tmp/index.scip" "$out.tmp" && mv "$out.tmp" "$out"; } || refuse "it could not be written"
