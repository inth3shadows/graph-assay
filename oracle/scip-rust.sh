#!/usr/bin/env bash
# SCIP-index a Rust repository with rust-analyzer, inside a pinned Docker image (docker/scip-rust.Dockerfile, built on
# first use). Indexing runs the repository's own code (build scripts and procedural macros), so it gets a container as
# your uid, with no network, no capabilities, no new privileges, bounded processes and memory (ORACLE_INDEX_MEMORY,
# default 16g), and nothing of the host to write to: the repository and the downloaded packages are read-only, and the
# work happens on a copy in memory that goes away with the container.
# The packages are downloaded before that, in a container with network that runs none of the repository's code: cargo
# reads `.cargo/config.toml` from the directory it starts in, so it starts in `/`. Inside the repository it would run
# the repository's own `rustc-wrapper`. Each run has a package folder of its own, in memory, removed after it.
# rust-analyzer exits 0 when a dependency, a build script or a macro is missing, and then answers less, or something
# else. So the repository is built before and after, rust-analyzer's own build is listened to (heard-cargo in the image),
# and oracle/rust-load.ts decides after each whether the index may be used. The program that rust-analyzer runs macros in
# is listened to as well: when it ends early, the functions that macros write are missing, without a word.
# What comes out of the container is data: bounded in size here, and printed as plain text.
# No index is written, and the reason is printed (exit 1), when: there is no Cargo.toml at the root, or no tracked
# Cargo.lock; a package cannot be downloaded; that check refuses the build; rust-analyzer would load the project from a
# rust-project.json; the program for macros ended early; a limit was reached; or the build changed a tracked file, so that
# the index would not match the source. Settled in #368; nothing scores these indexes yet (oracle/run.sh).
# Usage: scip-rust.sh <repo dir, with its own .git> <out.scip>
set -euo pipefail
[ $# -eq 2 ] || { sed -n '/^# Usage/p' "$0" >&2; exit 2; }
out=$2
rm -f -- "$out"   # an old index never stands for a refused repository
refuse() { echo "scip-rust.sh: no index: $*" >&2; exit 1; }
qa=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$1" && pwd) || refuse "no such folder"
mem=${ORACLE_INDEX_MEMORY:-16g}
[ -f "$repo/Cargo.toml" ] || refuse "no Cargo.toml at the repository's root"

sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-12; }
image=graph-assay-scip-rust:$(sha256 < "$qa/docker/scip-rust.Dockerfile")
# the sizes that docker's --memory takes, as oracle/sandboxed.ts reads them: 16g, 16GB, 1t
[[ $mem =~ ^([1-9][0-9]*)([mMgGtT])[bB]?$ ]] || refuse "ORACLE_INDEX_MEMORY takes a size such as 16g; got $mem"
mib=${BASH_REMATCH[1]}; case ${BASH_REMATCH[2]} in [gG]) mib=$((mib * 1024));; [tT]) mib=$((mib * 1048576));; esac
[ "$mib" -ge 1024 ] || refuse "ORACLE_INDEX_MEMORY must be 1g or more; got $mem"
room="It had $mem of memory for its processes and files together (ORACLE_INDEX_MEMORY raises it)" tmp=''
# The packages get 1/8 of the memory. They stay when the download's container ends, and count for no container then: so
# each container gets the other 7/8 as its limit. The kernel holds about 1.5 KB for each file beside its content: that is
# taken off, for one file in 16 KB (a registry's files have 45 KB on average).
files=$((mib * 1048576 / 8 / 17920)); mib=$((mib * 7 / 8))
# shellcheck source=oracle/container.sh
. "$qa/oracle/container.sh"   # starts the container, ends it when memory or processes run out, and removes it
tidy() { rm -f -- "$out.tmp"; }
get_image "$image" docker build -q --force-rm --platform linux/amd64 -t "$image" - < "$qa/docker/scip-rust.Dockerfile"

tmp=$dir/files; mkdir "$tmp"
packages=${dir##*/}-packages; volumes+=("$packages")
docker volume create --driver local --opt type=tmpfs --opt device=tmpfs --opt "o=size=$((files * 16))k,nr_inodes=$files,$own" "$packages" > /dev/null 2> "$dir/docker" & wait $! \
  || { tail -n 5 "$dir/docker" | plain; refuse "the folder for its packages could not be made"; }

# The offline container. rust-analyzer's macros keep files open, and stop without a word at the usual limit of 1024.
confined+=(--ulimit nofile=65536:65536 --platform linux/amd64)
start_box --network none -e CARGO_NET_OFFLINE=true "$(in_memory /work "$own,exec")" "$(in_memory /said "$own")" -v "$repo":/src:ro -v "$packages":/packages:ro "$image"
copy=/work/repo at=/
# run a command in there; what it prints stays there, in /said/out, and what its client prints goes nowhere
in_box() {
  local rc=0; docker exec -w "$at" --user "$me" "$box" sh -c 'exec nice -n 10 "$@" > /dev/null 2> /said/out' sh "$@" > /dev/null 2>&1 & wait $! || rc=$?
  within_limits; return "$rc"
}
take() { # <file in the container> <size limit> <file here>; read as a user that is not the build's, which could stop the reader
  local rc=0; look cat "$1" 2> /dev/null | head -c "$2" > "$3" & wait $! || rc=$?
  within_limits
  [ "$(wc -c < "$3")" -lt "$2" ] || refuse "$1 in the container has $2 bytes or more"
  [ "$rc" -eq 0 ] || refuse "$1 could not be read from the container"
}
said() { take /said/out 16777216 "$tmp/said"; tail -n 30 "$tmp/said" | plain; }

# git runs in there too, where the repository's own git settings can do no harm; safe.directory: also when the files are
# another user's than the caller's, as a mounted repository's are for root
in_box git -c safe.directory='*' -C /src ls-files --error-unmatch Cargo.lock || refuse "Cargo.lock is not tracked"

# none of the repository's code runs in this one, so it has no limit to watch, only a time
names+=("$box-get"); set -m
docker run --rm --init --name "$box-get" --user "$me" "${confined[@]}" "$(in_memory /tmp mode=1777)" \
  -v "$repo":/src:ro -v "$packages":/packages -w / "$image" \
  timeout 6h cargo fetch --quiet --locked --manifest-path /src/Cargo.toml 2>&1 | { head -c 65536; cat > /dev/null; } > "$tmp/get" & set +m
wait $! || { tail -n 30 "$tmp/get" | plain; refuse "its packages could not be downloaded (cargo's last lines are above). They may take 1/8 of its memory. $room"; }

in_box cp -a --no-preserve=ownership /src "$copy" || { said; refuse "it could not be copied"; }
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
  judge /said/out "$rc"
}
builds
in_box sh -c '[ ! -e rust-project.json ] && [ ! -e .rust-project.json ]' || refuse "rust-analyzer would read its rust-project.json instead of Cargo.toml"
in_box sh -c ': > /said/macros.exit' || refuse "the end of the program for macros could not be recorded"
scip=0; in_box env CARGO=/usr/local/bin/heard-cargo rust-analyzer scip . --output /work/index.scip || scip=$?
# before its own exit code: without its macros it mostly fails too, and for another reason
take /said/macros.exit 1000 "$tmp/macros"
[ ! -s "$tmp/macros" ] || refuse "the program that rust-analyzer runs macros in ended early (exit code $(head -n 1 "$tmp/macros" | plain 2>&1)), so the functions that macros write would be missing"
[ "$scip" -eq 0 ] || { said; refuse "rust-analyzer failed"; }
# It ran the build scripts that were due again, and does not say when one failed. No build, or more than one, is no
# exit code, and refused.
take /said/heard.exit 100 "$tmp/exit"
judge /said/heard "$(cat "$tmp/exit")"
# Only tracked files are compared: the index's reader leaves the others out.
# shellcheck disable=SC2016
in_box sh -c 'sums() { cd "$1" && git -c safe.directory="*" -C /src ls-files -z | sed -z "s|^|./|" | xargs -0 -r sha256sum 2>&1; }
  sums /src > /tmp/before; sums "$1" > /tmp/after; [ -s /tmp/before ] && diff /tmp/before /tmp/after >&2' sh "$copy" \
  || { said; refuse "its build changed the files above, so the index does not match the source"; }
# rust-analyzer builds the build scripts and macros only: does the rest build with what they gave it? After the
# comparison, because this can run a script again, and that can put a changed file back.
builds

take /work/index.scip 2147483648 "$tmp/index.scip"
[ -s "$tmp/index.scip" ] || refuse "rust-analyzer wrote an empty index"
# the last step is a rename in one directory, so a full disk never leaves half an index there
{ mv "$tmp/index.scip" "$out.tmp" && mv "$out.tmp" "$out"; } || refuse "it could not be written"
