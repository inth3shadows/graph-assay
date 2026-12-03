#!/usr/bin/env bash
# SCIP-index a Java/Kotlin repo with scip-java, inside the pinned Docker image.
# scip-java BUILDS the project (Maven/Gradle), which runs the project's own
# build plugins: keep it in the container, as your uid, with only the repo
# mounted, no capabilities, no new privileges, bounded processes and memory
# (ORACLE_INDEX_MEMORY, default 16g). It keeps the network: Maven and Gradle
# download the project's dependencies (SECURITY.md).
# Usage: scip-java.sh <repo dir>   (writes <repo>/index.scip)
set -euo pipefail
repo=$(cd "$1" && pwd)
# the 0.12.3 tag, pinned by digest (oracle/run.sh reads the version from this line)
image=sourcegraph/scip-java:0.12.3@sha256:2ad40207c69b0758fc0be783314fbb802232358acd648b5ecc2f870e372ee618
mem=${ORACLE_INDEX_MEMORY:-16g}
nice -n 10 docker run --rm -v "$repo":/sources -w /sources --user "$(id -u):$(id -g)" -e HOME=/tmp \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --memory "$mem" --memory-swap "$mem" \
  "$image" scip-java index --output /sources/index.scip
