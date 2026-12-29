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
# else. So the repository is built first, and oracle/rust-load.ts decides whether the index may be used.
# No index is written, and the reason is printed (exit 1), when: there is no Cargo.toml at the root, or no tracked
# Cargo.lock; a package cannot be downloaded; that check refuses the build; or the build changed a tracked file, so
# that the index would not match the source. Settled in #368; nothing scores these indexes yet (oracle/run.sh).
# Usage: scip-rust.sh <repo dir, with its own .git> <out.scip>
set -euo pipefail
[ $# -eq 2 ] || { sed -n '/^# Usage/p' "$0" >&2; exit 2; }
qa=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$1" && pwd)
out=$2
mem=${ORACLE_INDEX_MEMORY:-16g}
rm -f -- "$out"   # an old index never stands for a refused repository
refuse() { echo "scip-rust.sh: no index: $*" >&2; exit 1; }
[ -f "$repo/Cargo.toml" ] || refuse "no Cargo.toml at the repository's root"

sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -c1-12; }
image=graph-assay-scip-rust:$(sha256 < "$qa/docker/scip-rust.Dockerfile")
docker image inspect "$image" >/dev/null 2>&1 \
  || docker build -q --platform linux/amd64 -t "$image" - < "$qa/docker/scip-rust.Dockerfile" >/dev/null

tmp=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/scip-rust.XXXXXX")
box=
trap '[ -z "$box" ] || docker rm -f "$box" >/dev/null 2>&1 || true; rm -rf "${tmp:?}"' EXIT
mkdir "$tmp/packages"
limits=(--platform linux/amd64 --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges
  --pids-limit 4096 --memory "$mem" --memory-swap "$mem")

# The offline container. `sleep` bounds its life if this script is killed before it can remove it.
box=$(docker run -d --rm --init "${limits[@]}" --network none -e CARGO_NET_OFFLINE=true \
  -v "$repo":/src:ro -v "$tmp/packages":/packages:ro "$image" sleep 6h)
copy=/work/repo at=/
in_box() { docker exec -w "$at" "$box" nice -n 10 "$@"; }
# git runs in there too, where the repository's own git settings can do no harm
in_box git -C /src ls-files --error-unmatch Cargo.lock >/dev/null 2>&1 || refuse "Cargo.lock is not tracked"

docker run --rm "${limits[@]}" -v "$repo":/src:ro -v "$tmp/packages":/packages -w / "$image" \
  cargo fetch --quiet --locked --manifest-path /src/Cargo.toml >&2 || refuse "its packages could not be downloaded"

in_box cp -a /src "$copy"; at=$copy
in_box cargo metadata --locked --offline --format-version 1 > "$tmp/metadata.json" || refuse "cargo metadata failed"
checked=0
in_box cargo check --quiet --workspace --all-targets --keep-going --locked --offline --message-format=json \
  > "$tmp/messages.json" 2> "$tmp/stderr" || checked=$?
node "$qa/oracle/rust-load.ts" "$tmp/metadata.json" "$tmp/messages.json" "$tmp/stderr" "$checked" \
  || { tail -n 30 "$tmp/stderr" >&2; refuse "it did not build (above), so rust-analyzer would answer wrongly without a word"; }

in_box rust-analyzer scip . --output /tmp/index.scip >&2 || refuse "rust-analyzer failed"
# rust-analyzer ran the build scripts again, so this comes after it. New files are no change: the index's reader
# leaves out what is not tracked.
compared=0; in_box diff -rq --no-dereference --exclude=.git /src "$copy" > "$tmp/changed" || compared=$?
[ "$compared" -le 1 ] || refuse "the copy could not be compared with the repository"
if grep -v "^Only in $copy" "$tmp/changed" >&2; then refuse "its build changed the files above, so the index does not match the source"; fi

in_box cat /tmp/index.scip > "$tmp/index.scip"
[ -s "$tmp/index.scip" ] || refuse "rust-analyzer wrote an empty index"
mv "$tmp/index.scip" "$out"
