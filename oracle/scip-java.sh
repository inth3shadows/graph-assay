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
# the sizes that docker's --memory takes, as oracle/sandboxed.ts reads them: 16g, 16GB, 1t
[[ $mem =~ ^([1-9][0-9]*)([mMgGtT])[bB]?$ ]] || refuse "ORACLE_INDEX_MEMORY takes a size such as 16g; got $mem"
mib=${BASH_REMATCH[1]}; case ${BASH_REMATCH[2]} in [gG]) mib=$((mib * 1024));; [tT]) mib=$((mib * 1048576));; esac
[ "$mib" -ge 1024 ] || refuse "ORACLE_INDEX_MEMORY must be 1g or more; got $mem"
tool=$(build_tool_of "$repo")
extra=(); while IFS= read -r a; do extra+=("$a"); done < <(maven_args_of "$repo")   # bash 3.2 has no mapfile
[ -L "$repo/index.scip" ] || [ ! -d "$repo/index.scip" ] || refuse "index.scip is a folder in $repo"
rm -f -- "$repo/index.scip"   # an old one would pass for this build's, and a link would be written through

# Files in memory count towards the container's limit, so half of it is for them and half for the processes: a full
# folder then says so before the kernel ends a process. /said holds what the build prints, away from what it can fill.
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

room="It had $mem of memory, half of it for files (ORACLE_INDEX_MEMORY raises both)"
docker exec "$box" sh -c 'cp -a /src/. /sources/ 2> /said/out' \
  || { docker exec "$box" tail -n 3 /said/out | LC_ALL=C tr -cd '\11\12\40-\176' >&2; refuse "the repository could not be copied. $room"; }
rc=0
docker exec "$box" sh -c 'exec nice -n 10 "$@" > /said/out 2>&1' sh \
  scip-java index --output /sources/index.scip ${tool:+--build-tool="$tool"} ${extra[@]+-- "${extra[@]}"} || rc=$?
docker exec "$box" tail -c 16777216 /said/out | LC_ALL=C tr -cd '\11\12\40-\176' || refuse "its container ended. $room"
# scip-java tries the next older Java when one fails, so a build that ran out of room can still end well: as another build
killed=$(docker exec "$box" sed -n 's/^oom_kill //p' /sys/fs/cgroup/memory.events) || killed=
[ -n "$killed" ] || refuse "its container does not say whether a process ran out of memory"
[ "$killed" = 0 ] || refuse "a process ran out of memory. $room"
[ "$(docker exec "$box" stat -c %s /said/out)" -lt 268435456 ] || refuse "it printed 256 MB or more"
! docker exec "$box" grep -qi 'no space left on device' /said/out \
  || refuse "a folder was full, or the build itself prints \"No space left on device\". $room"
[ "$rc" -eq 0 ] || refuse "scip-java failed ($rc)"

tmp=$(mktemp "$repo/.index.XXXXXX")
docker exec "$box" sh -c '[ ! -e /sources/index.scip ] || cat /sources/index.scip' | head -c 2147483648 > "$tmp" || refuse "it could not be read from the container"
[ "$(wc -c < "$tmp")" -lt 2147483648 ] || refuse "the index has 2 GiB or more"
[ ! -s "$tmp" ] || { chmod 644 "$tmp"; mv -f -- "$tmp" "$repo/index.scip"; }
if [ ! -s "$repo/index.scip" ]; then
  # A POM that sets the compiler's fork, executable or compilerId itself (an errorprone compilerId, say) beats
  # scip-java's -D properties the same way commons-parent does: the build succeeds and writes no SemanticDB.
  echo "scip-java.sh: no index written. If Maven's compile lines above lack 'forked', the POM sets the compiler's fork, executable or compilerId itself (TECHNICAL.md, scip-java)." >&2
  exit 1
fi
