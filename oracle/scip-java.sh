#!/usr/bin/env bash
# SCIP-index a Java/Kotlin repo with scip-java, inside the pinned Docker image.
# scip-java BUILDS the project (Maven/Gradle), which runs the project's own
# build plugins: keep it in the container, as your uid, with only the repo
# mounted, read-only, no capabilities, no new privileges, bounded processes and
# memory (ORACLE_INDEX_MEMORY, default 16g). It keeps the network: Maven and
# Gradle download the project's dependencies (SECURITY.md).
# Nothing in there can write to a disk: every folder that takes a file is in
# memory, and has a size. A build that ran out of room gives no index.
# The build tool is scip-java's own pick, unless ORACLE_JVM_BUILD_TOOL names one
# (maven, gradle, ..., any case); a repo with a pom.xml and another build scip-java
# detects (Gradle, sbt, Mill, Bazel) gets maven, because scip-java refuses to pick.
# No index written is a failure (exit 1).
# Usage: scip-java.sh <repo dir>                  (writes <repo>/index.scip)
#        scip-java.sh --build-tool-of <repo dir>  (prints the --build-tool it passes, or nothing)
#        scip-java.sh --maven-args-of <repo dir>  (prints the Maven arguments it adds, one a line)
set -euo pipefail
build_tool_of() {
  if [ -n "${ORACLE_JVM_BUILD_TOOL:-}" ]; then
    [[ $ORACLE_JVM_BUILD_TOOL =~ ^[A-Za-z]+$ ]] || { echo "scip-java.sh: ORACLE_JVM_BUILD_TOOL must be a build tool name (maven, gradle, ...)" >&2; exit 2; }
    # scip-java compares names case-insensitively; one spelling, one cache key (tr: bash 3.2 has no ${v,,})
    printf '%s\n' "$ORACLE_JVM_BUILD_TOOL" | tr '[:upper:]' '[:lower:]'
  elif [ -f "$1/pom.xml" ]; then
    # the files scip-java 0.12.3 detects each other build tool by (Gradle, sbt, Mill, Bazel, its own config), plus settings.gradle.kts
    local m; for m in build.gradle build.gradle.kts settings.gradle settings.gradle.kts gradlew build.sbt project/build.properties build.sc WORKSPACE scip-java.json lsif-java.json; do
      [ -f "$1/$m" ] && { echo maven; return; }
    done
  fi
  return 0
}
# Maven's arguments after scip-java's own. scip-java swaps in its javac with -Dmaven.compiler.fork/executable;
# Apache commons-parent sets the compiler's <fork> and <executable> from commons.compiler.fork/javac instead,
# which win, so the build compiles unforked and writes no SemanticDB: point those at scip-java's javac too.
# Anything after `--` replaces scip-java's goals (0.12.3: finalBuildCommand), so they come first, as it runs them.
# Only a POM whose own <parent> is commons-parent (comments removed); a grandparent is not followed.
maven_args_of() {
  local tool; tool=$(build_tool_of "$1")
  { [ -z "$tool" ] || [ "$tool" = maven ]; } && [ -f "$1/pom.xml" ] \
    && tr -d '[:space:]' < "$1/pom.xml" | sed -E 's/<!--([^-]|-[^-])*-->//g' | grep -o '<parent>.*</parent>' | sed 's#</parent>.*#</parent>#' \
      | grep -q '<artifactId>commons-parent</artifactId>' \
    && printf '%s\n' --batch-mode clean verify -DskipTests -Dcommons.compiler.fork=true '-Dcommons.compiler.javac=${maven.compiler.executable}'
  return 0
}
case "${1:-}" in
  --build-tool-of) build_tool_of "$(cd "$2" && pwd)"; exit 0;;
  --maven-args-of) maven_args_of "$(cd "$2" && pwd)"; exit 0;;
esac
repo=$(cd "$1" && pwd)
# the 0.12.3 tag, pinned by digest (oracle/run.sh reads the version from this line)
image=sourcegraph/scip-java:0.12.3@sha256:2ad40207c69b0758fc0be783314fbb802232358acd648b5ecc2f870e372ee618
mem=${ORACLE_INDEX_MEMORY:-16g}
refuse() { printf '\nscip-java.sh: no index written: %s\n' "$*" >&2; exit 1; }
[ -L "$repo/index.scip" ] || [ ! -d "$repo/index.scip" ] || refuse "index.scip is a folder in $repo"
rm -f -- "$repo/index.scip" 2>/dev/null || refuse "$repo cannot be written"   # an old one would pass for this build's, and a link would be written through
# the sizes that docker's --memory takes, as oracle/sandboxed.ts reads them: 16g, 16GB, 1t
[[ $mem =~ ^([1-9][0-9]*)([mMgGtT])[bB]?$ ]] || refuse "ORACLE_INDEX_MEMORY takes a size such as 16g; got $mem"
mib=${BASH_REMATCH[1]}; case ${BASH_REMATCH[2]} in [gG]) mib=$((mib * 1024));; [tT]) mib=$((mib * 1048576));; esac
[ "$mib" -ge 1024 ] || refuse "ORACLE_INDEX_MEMORY must be 1g or more; got $mem"
tool=$(build_tool_of "$repo")
extra=(); while IFS= read -r a; do extra+=("$a"); done < <(maven_args_of "$repo")   # bash 3.2 has no mapfile

# Files in memory count towards the container's limit, so half of it is for them and half for the processes: a full
# folder then says so before the kernel ends a process. /said (256 MB more) holds what the build prints, away from what
# it can fill; Docker's own /dev/shm is 64 MB.
# Java looks up its home folder by user, not in HOME; the other two options are the image's own.
# apport (Ubuntu's crash handler) writes the memory of a crashed program to the host's disk when it takes it for one of
# the host's, which it does for all in system.slice, where Docker puts containers.
box='' tmp=''
trap '[ -z "$box" ] || docker rm -f "$box" >/dev/null 2>&1 || true; [ -z "$tmp" ] || rm -f -- "$tmp"' EXIT
own="uid=$(id -u),gid=$(id -g),mode=755"
box=$(docker run -d --rm --init -v "$repo":/src:ro -w /sources --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e "JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=80.0 -XX:+UseContainerSupport -Duser.home=/tmp" \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --memory "$mem" --memory-swap "$mem" --oom-score-adj 1000 \
  --read-only --log-driver none --ulimit core=1 --cgroup-parent graph-assay.slice \
  --tmpfs "/tmp:size=$((mib * 3 / 8))m,mode=1777,exec" --tmpfs "/sources:size=$((mib / 8))m,$own,exec" --tmpfs "/said:size=256m,$own" \
  --entrypoint sleep "$image" 6h) || refuse "its container did not start"   # `sleep` bounds its life if this script is killed

# Read as a user of its own, and bounded.
look() { docker exec -w / --user 65534:65534 "$box" "$@"; }
within_limits() {   # as the kernel counted; asked after the build, and again after the index was taken
  local killed='' forks=''
  killed=$(look sed -n 's/^oom_kill //p' /sys/fs/cgroup/memory.events) && forks=$(look sed -n 's/^max //p' /sys/fs/cgroup/pids.events) || true
  [ -n "$killed" ] && [ -n "$forks" ] || refuse "its container ended, or does not say whether it reached a limit. $room"
  [ "$killed" = 0 ] || refuse "a process ran out of memory. $room"
  [ "$forks" = 0 ] || refuse "it reached the limit of 4096 processes"
}
room="It had $mem of memory, half of it for files (ORACLE_INDEX_MEMORY raises both)"
docker exec "$box" sh -c 'cp -a --no-preserve=ownership /src/. /sources/ 2> /said/out' \
  || { look tail -n 3 /said/out | LC_ALL=C tr -cd '\11\12\40-\176' >&2; refuse "the repository could not be copied; cp's last lines are above. $room"; }
rc=0
docker exec "$box" sh -c 'exec nice -n 10 "$@" > /said/out 2>&1' sh \
  scip-java index --output /sources/index.scip ${tool:+--build-tool="$tool"} ${extra[@]+-- "${extra[@]}"} || rc=$?
look tail -c 16777216 /said/out | head -c 16777216 | LC_ALL=C tr -cd '\11\12\40-\176' || refuse "its output could not be read. $room"
# scip-java tries the next older Java when one fails, so a build that ran out of room can still end well: as another build
within_limits
[ "$(look stat -c %s /said/out)" -lt 268435456 ] || refuse "it printed 256 MB or more"
# A program that writes to a full folder through mapped memory gets a bus error instead. Only Java's own two messages for
# it count: the bare words "Bus error" are in the output of sound builds too. grep's two results are printed, so that a
# `docker exec` that failed is none.
full=$(look sh -c 'grep -qi "no space left on device" /said/out; a=$?
  grep -qE "unsafe memory access operation|SIGBUS \(0x" /said/out; echo "$a$?"') || full=
case $full in
  11) ;;
  0?|?0) refuse "a folder was full, or the build itself prints \"No space left on device\" or Java's message for a bus error. $room" ;;
  *) refuse "its output could not be searched. $room" ;;
esac
[ "$rc" -eq 0 ] || refuse "scip-java failed ($rc)"

tmp=$(mktemp "$repo/.index.XXXXXX" 2>/dev/null) || refuse "$repo cannot be written"
# read as the build's own user, because /sources has the repository's mode; so nothing but the bounded index is taken
docker exec "$box" sh -c '[ ! -e /sources/index.scip ] || cat /sources/index.scip' 2>/dev/null | head -c 2147483648 > "$tmp" || rc=$?
within_limits
[ "$rc" -eq 0 ] || refuse "the index could not be read from the container"
[ "$(wc -c < "$tmp")" -lt 2147483648 ] || refuse "the index has 2 GiB or more"
[ ! -s "$tmp" ] || { chmod 644 "$tmp"; mv -f -- "$tmp" "$repo/index.scip"; }
if [ ! -s "$repo/index.scip" ]; then
  # A POM that sets the compiler's fork, executable or compilerId itself (an errorprone compilerId, say) beats
  # scip-java's -D properties the same way commons-parent does: the build succeeds and writes no SemanticDB.
  echo "scip-java.sh: no index written. If Maven's compile lines above lack 'forked', the POM sets the compiler's fork, executable or compilerId itself (TECHNICAL.md, scip-java)." >&2
  exit 1
fi
