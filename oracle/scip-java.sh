#!/usr/bin/env bash
# SCIP-index a Java/Kotlin repo with scip-java, inside the pinned Docker image.
# scip-java BUILDS the project (Maven/Gradle), which runs the project's own
# build plugins: keep it in the container, as your uid, with only the repo
# mounted, no capabilities, no new privileges, bounded processes and memory
# (ORACLE_INDEX_MEMORY, default 16g). It keeps the network: Maven and Gradle
# download the project's dependencies (SECURITY.md).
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
tool=$(build_tool_of "$repo")
extra=(); while IFS= read -r a; do extra+=("$a"); done < <(maven_args_of "$repo")   # bash 3.2 has no mapfile
nice -n 10 docker run --rm -v "$repo":/sources -w /sources --user "$(id -u):$(id -g)" -e HOME=/tmp \
  --cap-drop ALL --security-opt no-new-privileges --pids-limit 4096 --memory "$mem" --memory-swap "$mem" \
  "$image" scip-java index --output /sources/index.scip ${tool:+--build-tool="$tool"} ${extra[@]+-- "${extra[@]}"}
if [ ! -s "$repo/index.scip" ]; then
  # A POM that sets the compiler's fork, executable or compilerId itself (an errorprone compilerId, say) beats
  # scip-java's -D properties the same way commons-parent does: the build succeeds and writes no SemanticDB.
  echo "scip-java.sh: no index written. If Maven's compile lines above lack 'forked', the POM sets the compiler's fork, executable or compilerId itself (TECHNICAL.md, scip-java)." >&2
  exit 1
fi
