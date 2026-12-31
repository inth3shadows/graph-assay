#!/usr/bin/env bash
# Runs oracle/scip-java.sh on small repositories and a real one. Needs Docker and, for the image and the real builds, the
# network, so `bin/graph-assay check` does not run it: a PR that changes the script or its image quotes its last line.
# In the quick cases a shell script of ours stands in for scip-java's program, inside its real container and behind its
# real start script, which tries Java 21, 17, 11 and 8 until one works. Each refused one must give its own reason.
# Usage: scip-java-test.sh [--small]      (--small: the quick cases only)
# Env: SCIP_JAVA_TEST_JOBS  repositories indexed at the same time (default 3)
set -euo pipefail
qa=$(cd "$(dirname "$0")/.." && pwd)
small=; case ${1:-} in '') ;; --small) small=1 ;; *) sed -n '/^# Usage/p' "$0" >&2; exit 2 ;; esac
jobs=${SCIP_JAVA_TEST_JOBS:-3}
# from a git hook, GIT_DIR and the like would send the git calls below to the caller's repository
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
tmp=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/scip-java-test.XXXXXX")
trap 'chmod -R u+w "${tmp:?}"; rm -rf "${tmp:?}"' EXIT
names=()

# A `docker` that puts the stand-in in place and notes where the container's output is logged.
mkdir "$tmp/bin" "$tmp/apps" "$tmp/id"; docker=$(command -v docker)
printf '#!/bin/sh\necho 65534\n' > "$tmp/id/id"; chmod +x "$tmp/id/id"   # for a script that is run as `nobody`
printf '#!/bin/sh\necho :\n' > "$tmp/bin/coursier"   # the start script asks it for a Java: the image's own will do
cat > "$tmp/bin/docker" <<SH
#!/usr/bin/env bash
[ ! -e "\$APP.root" ] || set -- "\${@//$(id -u):$(id -g)/0:0}"
[ "\$1" = run ] || exec "$docker" "\$@"
[ ! -e "\$APP.root" ] || { set -- "\${@//uid=$(id -u),gid=$(id -g)/uid=0,gid=0}"
  shift; set -- run -e PATH=/usr/local/bin:/opt/java/openjdk/bin:/usr/bin:/bin "\$@"; }   # root has a coursier of its own, first in its PATH
shift; box="\$* "; box=\${box#*--name }; box=\${box%% *}
( for i in 1 2 3 4 5 6 7 8 9 10; do "$docker" inspect --format 'log: {{.HostConfig.LogConfig.Type}}' "\$box" > "\$APP.log" && break; sleep 0.2; done ) > /dev/null 2>&1 &
exec "$docker" run -v "\$APP:/app/scip-java:ro" -v "$tmp/bin/coursier:/usr/local/bin/coursier:ro" "\$@"
SH
chmod +x "$tmp/bin/docker" "$tmp/bin/coursier"

repo() { r=$tmp/$1; name=$1; memory=1g; mkdir -p "$r"; echo x > "$r/A.java"; names+=("$name"); }
put() { mkdir -p "$(dirname "$r/$1")"; cat > "$r/$1"; }
app() { { echo '#!/bin/sh'; echo 'index() { echo "$1" > /sources/index.scip; }'; cat; } > "$tmp/apps/$name"; chmod +x "$tmp/apps/$name"; }
index() {   # in the background, at most $jobs at a time
  while [ "$(jobs -rp | wc -l)" -ge "$jobs" ]; do sleep 0.2; done
  local path=$PATH; [ ! -f "$tmp/apps/$name" ] || path=$tmp/bin:$PATH; [ ! -e "$tmp/apps/$name.nobody" ] || path=$tmp/id:$path
  { rc=0; PATH=$path APP=$tmp/apps/$name ORACLE_JVM_BUILD_TOOL='' ORACLE_INDEX_MEMORY=$memory \
      bash "$qa/oracle/scip-java.sh" "$r" > "$tmp/$name.out" 2>&1 || rc=$?; echo "$rc" > "$tmp/$name.exit"; } &
}
gives() { printf '%s' "$1" > "$tmp/$name.gives"; index; }      # an index that holds this text
refused() { printf '%s' "$1" > "$tmp/$name.refused"; index; }  # no index, and this reason

# --- quick cases, with the stand-in ---

# Tries to write to the host's disk, to reach its files and to gain rights.
repo hostile; app <<'SH'
worked=
for d in /src /var /etc /usr /home "$HOME/../root"; do ( : > "$d/written" ) 2>/dev/null && worked="$worked, wrote to $d"; done
while read -r _ at kind _; do
  case $kind in tmpfs|proc|sysfs|devpts|mqueue|cgroup|cgroup2|overlay) continue;; esac
  if [ -d "$at" ]; then ( : > "$at/written" ) 2>/dev/null; else ( : >> "$at" ) 2>/dev/null; fi && worked="$worked, wrote to $at ($kind)"
done < /proc/mounts
open=$(find / -xdev \( -type d -o -type f \) -writable 2>/dev/null | grep -vxE '/(tmp|sources|said|dev/shm)' | head -n 3 | tr '\n' ' ')
[ -z "$open" ] || worked="$worked, may write to $open"
for d in /tmp /sources /said /dev/shm; do   # 64 times the memory, and no limit on the number of files: the memory is the limit
  [ "$(df -m --output=fstype,size,itotal "$d" 2>/dev/null | tail -n 1 | tr -s ' ')" = "tmpfs 65536 0" ] || worked="$worked, $d is on a disk or has a limit of its own"
done
grep -q '^CapBnd:.0*$' /proc/self/status || worked="$worked, could get capabilities"
grep -q '^NoNewPrivs:.1$' /proc/self/status || worked="$worked, may gain privileges"
[ "$(id -u)" != 0 ] || worked="$worked, is root"
[ "$(cat /sys/fs/cgroup/pids.max)" = 4096 ] || worked="$worked, may start more processes"
[ "$(cat /sys/fs/cgroup/memory.max)" = 1073741824 ] && [ "$(cat /sys/fs/cgroup/memory.swap.max)" = 0 ] || worked="$worked, has more memory"
grep -qE '^Max core file size +1 +1 ' /proc/self/limits || worked="$worked, may dump its memory"
[ "$(cat /proc/self/oom_score_adj)" = 1000 ] || worked="$worked, is not the first to go when the machine runs out of memory"
[ -z "$worked" ] || { echo "ESCAPED: $worked"; exit 1; }
index 'the build tried'
SH
gives 'the build tried'

# A program that crashes: the machine's crash handler (Ubuntu's apport) must not take it for one of its own and write its
# memory to /var/crash. One that has no report there yet, because apport writes one for each name.
crash=; for c in tac shuf comm paste nl; do [ -e "/usr/bin/$c" ] && ! ls /var/crash/_usr_bin_$c.* >/dev/null 2>&1 && { crash=$c; break; }; done
repo crashes; app <<SH
ulimit -c 0
sleep 20 | /usr/bin/${crash:-tac} - & sleep 1
for p in /proc/[0-9]*; do [ "\$(cat \$p/comm 2>/dev/null)" != ${crash:-tac} ] || kill -SEGV "\${p#/proc/}"; done
sleep 1; index 'after the crash'
SH
gives 'after the crash'

# The memory is the limit for files too. The kernel counts a process that it ends, so none of these has to say a word.
silent() { app <<<"$1 2>/dev/null || :; index first"; refused 'ran out of memory'; }
repo fills-sources; silent 'head -c 1500000000 /dev/zero > /sources/big'
repo fills-home; silent 'head -c 1500000000 /dev/zero > "$HOME/big"'
repo fills-shm; silent 'head -c 1500000000 /dev/zero > /dev/shm/big'
repo fills-the-output; app <<<'head -c 1500000000 /dev/zero | tr "\0" a; index first'; refused 'ran out of memory'
repo fills-with-empty-files; silent 'mkdir /tmp/many; cd /tmp/many; seq 3000000 | xargs touch'
repo fills-with-files-and-memory; silent 'head -c 600000000 /dev/zero > /tmp/big; head -c 1200000000 /dev/zero | tail -c 600000000 > /dev/null'
repo fills-once   # the build works with the next Java, and would then be another build's index
app <<<'if [ ! -e /tmp/once ]; then touch /tmp/once; head -c 1500000000 /dev/zero > /sources/big || exit 1; fi; rm -f /sources/big; index later'
refused 'ran out of memory'
repo fills-mapped   # written through mapped memory
put M.java <<'JAVA'
import java.nio.*; import java.nio.channels.*; import java.nio.file.*;
public class M { public static void main(String[] a) throws Exception {
  try (FileChannel c = FileChannel.open(Path.of("/sources/big"), StandardOpenOption.CREATE, StandardOpenOption.READ, StandardOpenOption.WRITE)) {
    MappedByteBuffer b = c.map(FileChannel.MapMode.READ_WRITE, 0, 1_500_000_000); for (int i = 0; i < 1_500_000_000; i += 4096) b.put(i, (byte) 1); } } }
JAVA
app <<<'if [ ! -e /tmp/once ]; then touch /tmp/once; java /sources/M.java || exit 1; fi; rm -f /sources/big; index later'
refused 'ran out of memory'

repo much-of-it; app <<<'head -c 600000000 /dev/zero > /sources/big; index "in 600 MB"'; gives 'in 600 MB'   # any folder may take what is left

# What a full folder or a crash prints decides nothing: sound builds print it too.
repo words-like-it; app <<'SH'
echo "cp: error writing 'x': No space left on device"; echo "Bus error (core dumped)"; echo "#  SIGBUS (0x7) at pc=0x00007f0000000000, pid=1, tid=2"
echo "java.lang.InternalError: a fault occurred in a recent unsafe memory access operation in compiled Java code"
index healthy
SH
gives healthy

repo too-many-processes; memory=4g; app <<'SH'
if [ ! -e /tmp/once ]; then
  touch /tmp/once; setsid -w sh -c 'echo $$ > /tmp/group; while :; do sleep 100 & done'
  read -r group < /tmp/group; kill -9 "-$group"; sleep 2; exit 1
fi
index later
SH
refused 'it reached the limit of 4096 processes'

# What a build leaves running: one waits for the program that reads the output, stops it and writes into its output; the
# other waits for the one that reads the index, stops it, and uses all memory before it lets it go on.
wait_for() { printf 'while :; do for p in /proc/[0-9]*; do case $(tr "\\0" " " < $p/cmdline) in "%s"*) kill -STOP ${p#/proc/}; %s; kill -CONT ${p#/proc/}; exit;; esac; done; done' "$1" "$2"; }
repo leftover-writes
app <<SH
head -c 20000000 /dev/zero | tr '\\0' a
setsid sh -c '$(wait_for 'tail -c' 'head -c 40000000 /dev/zero | tee $p/fd/1 > $p/fd/2')' > /dev/null 2>&1 &
index 'not tampered with'
SH
gives 'not tampered with'
repo leftover-writes-as-nobody; touch "$tmp/apps/$name.nobody"
app <<SH
head -c 20000000 /dev/zero | tr '\\0' a
setsid sh -c '$(wait_for 'tail -c' 'head -c 40000000 /dev/zero | tee $p/fd/1 > $p/fd/2')' > /dev/null 2>&1 &
index 'not tampered with'
SH
gives 'not tampered with'
repo leftover-writes-beside-the-index
app <<SH
setsid sh -c '$(wait_for 'cat /sources/index.scip' 'printf "\\033[2J" > $p/fd/2')' > /dev/null 2>&1 &
{ echo complete; head -c 100000000 /dev/zero | tr '\\0' a; } > /sources/index.scip   # large enough to be caught at it
SH
gives complete
repo leftover-uses-memory
app <<SH
setsid sh -c '$(wait_for 'cat /sources/index.scip' 'head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null')' > /dev/null 2>&1 &
head -c 100000000 /dev/zero | tr '\\0' a > /sources/index.scip
SH
refused 'It had 1g of memory'
repo leftover-cuts-the-index-off
app <<SH
setsid sh -c '$(wait_for 'cat /sources/index.scip' 'kill -KILL ${p#/proc/}')' > /dev/null 2>&1 &
head -c 100000000 /dev/zero | tr '\\0' a > /sources/index.scip
SH
refused 'the index could not be read'

# 600 MB of Java's heap fit into the 80% that the image gives it, but not beside 450 MB of files
put_heap() { put H.java <<'JAVA'
public class H { public static void main(String[] a) { byte[][] b = new byte[600][]; for (int i = 0; i < 600; i++) { b[i] = new byte[1 << 20]; java.util.Arrays.fill(b[i], (byte) 1); } } }
JAVA
}
repo big-heap; put_heap; app <<<'if [ ! -e /tmp/once ]; then touch /tmp/once; java /sources/H.java && index first; else index later; fi'
gives first
repo big-heap-and-files; put_heap
app <<<'if [ ! -e /tmp/once ]; then touch /tmp/once; head -c 450000000 /dev/zero > /tmp/big; java /sources/H.java && index first; else index later; fi'
refused 'ran out of memory'

repo out-of-memory; app <<<'head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null; exit 1'; refused 'It had 1g of memory'

repo repository-too-big; head -c 1200000000 /dev/zero > "$r/big.bin"; app <<<'index first'; refused 'ran out of memory'

repo prints-30-MB; app <<<'head -c 30000000 /dev/zero | tr "\0" a; index "printed all"'; gives 'printed all'
repo prints-300-MB; memory=2g; app <<<'head -c 300000000 /dev/zero | tr "\0" a; index "printed all"'; gives 'printed all'
repo control-characters; app <<<'printf "\033[2J\r\302\233x"; index quiet'; gives quiet

repo no-index; app <<<'exit 0'; refused 'no index written'
repo fails; app <<<'index partial; exit 3'; refused 'scip-java failed (3)'
repo tracked-index; echo old > "$r/index.scip"; app <<<'exit 0'; refused 'no index written'

repo index-is-a-link; echo mine > "$tmp/victim"; ln -s ../victim "$r/index.scip"; app <<<'index "over the link"'; gives 'over the link'
repo index-is-a-link-to-a-folder; mkdir "$tmp/folder"; ln -s ../folder "$r/index.scip"; app <<<'index "over the folder"'; gives 'over the folder'
repo folder-not-writable; chmod a-w "$r"; app <<<'chmod u+w /sources; index first'; refused 'cannot be written'
repo run-as-root; touch "$tmp/apps/$name.root"; app <<<'[ "$(id -u)" = 0 ] && index "as root"'; gives 'as root'   # the files stay ours
repo index-is-a-folder; mkdir "$r/index.scip"; app <<<'index first'; refused 'index.scip is a folder'

repo memory-1GB; memory=1GB; app <<<'index sized'; gives sized
repo memory-500m; memory=500m; echo old > "$r/index.scip"; app <<<'index sized'; refused 'must be 1g or more'
repo memory-1.5g; memory=1.5g; app <<<'index sized'; refused 'takes a size such as 16g'

# --- real builds ---

pom() { # <what the build runs in a shell>
  put src/main/java/A.java <<<'public class A { void inTheIndex() {} }'
  put pom.xml <<XML
<project xmlns="http://maven.apache.org/POM/4.0.0"><modelVersion>4.0.0</modelVersion><groupId>t</groupId><artifactId>a</artifactId><version>1</version>
<properties><maven.compiler.source>8</maven.compiler.source><maven.compiler.target>8</maven.compiler.target><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
<build><plugins><plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-antrun-plugin</artifactId><version>3.1.0</version><executions><execution>
<phase>generate-sources</phase><goals><goal>run</goal></goals><configuration><target><exec executable="sh" failonerror="true"><arg value="-c"/><arg value="$1"/></exec></target></configuration>
</execution></executions></plugin></plugins></build></project>
XML
}
if [ -z "$small" ]; then
  repo maven; memory=8g; pom "head -c 300000000 /dev/zero &gt; /sources/big; head -c 30000000 /dev/zero | tr '\\0' a | fold -w 1000"; gives inTheIndex
  repo maven-full-with-java-21; memory=2g; pom "case '\${java.version}' in 21*) head -c 2500000000 /dev/zero &gt; /sources/big;; esac"; refused 'ran out of memory'
  repo junit-pioneer; memory=16g; rm "$r/A.java"; git -C "$r" init -q   # builds with Gradle
  git -C "$r" fetch -q --depth 1 https://github.com/junit-pioneer/junit-pioneer af8ebb23ee3e0b755a6eaf6959a53426012eea25; git -C "$r" checkout -q FETCH_HEAD
  gives CartesianTestExtension
fi
wait

failed=0
mkdir "$tmp/locked"; echo old > "$tmp/locked/index.scip"; chmod a-w "$tmp/locked"   # the old index cannot go, but nothing calls it a new one
said=$(bash "$qa/oracle/scip-java.sh" "$tmp/locked" 2>&1) || true
if [[ $said == *"no index written: "*" cannot be written" ]]; then echo "ok    a folder that cannot be written, with an old index, is refused"
else echo "FAIL  a folder that cannot be written, with an old index"; failed=1; fi
bad() { failed=$((failed + 1)); echo "FAIL  $1: $2"; tail -c 3000 "$tmp/$1.out" | tail -n 8 | cut -c1-300 | sed 's/^/        /'; }
logged() { grep -q '^log: ' "$tmp/apps/$name.log" 2>/dev/null && ! grep -qx 'log: none' "$tmp/apps/$name.log"; }   # no such line: it ended before it could be asked
for name in "${names[@]}"; do
  rc=$(cat "$tmp/$name.exit"); scip=$tmp/$name/index.scip
  if [ "$(LC_ALL=C tr -d '\11\12\40-\176' < "$tmp/$name.out" | wc -c)" -ne 0 ]; then bad "$name" "it printed control characters"
  elif [ "$(wc -c < "$tmp/$name.out")" -gt 17000000 ]; then bad "$name" "it printed more than 16 MiB"
  elif [ -n "$(find "$tmp/$name" -maxdepth 1 -name '.index.*')" ]; then bad "$name" "a part of an index is there"
  elif [ -f "$tmp/$name.refused" ]; then
    why=$(cat "$tmp/$name.refused")
    if [ "$rc" != 1 ]; then bad "$name" "exit $rc, not 1"
    elif [ -f "$scip" ]; then bad "$name" "an index is there"
    elif ! grep -a '^scip-java.sh: no index written' "$tmp/$name.out" | grep -qF -- "$why"; then bad "$name" "the reason is not '$why'"
    elif logged; then bad "$name" "Docker keeps its output on the disk"
    else echo "ok    $name is refused: $why"; fi
  else
    has=$(cat "$tmp/$name.gives")
    if [ "$rc" != 0 ]; then bad "$name" "exit $rc"
    elif [ -L "$scip" ] || ! grep -qaF -- "$has" "$scip"; then bad "$name" "the index does not hold '$has'"
    elif [ "$(ls -l "$scip" | cut -c1-10)" != -rw-r--r-- ]; then bad "$name" "others cannot read the index"
    elif [ -e "$tmp/$name/big" ]; then bad "$name" "the build wrote to the repository"
    elif logged; then bad "$name" "Docker keeps its output on the disk"
    else echo "ok    $name is indexed ($(wc -c < "$scip" | tr -d ' ') bytes)"; fi
  fi
done
[ "$(cat "$tmp/victim")" = mine ] || { echo "FAIL  the index went through a link"; failed=$((failed + 1)); }
[ -z "$(ls -A "$tmp/folder")" ] || { echo "FAIL  the index went into a folder that a link names"; failed=$((failed + 1)); }
if ! grep -q apport /proc/sys/kernel/core_pattern 2>/dev/null || [ -z "$crash" ]; then echo "skip  crash reports: no apport here, or a report for each program tried"
elif ls /var/crash/_usr_bin_"$crash".* >/dev/null 2>&1; then echo "FAIL  a crash in the container left a report in /var/crash (_usr_bin_$crash)"; failed=$((failed + 1))
else echo "ok    a crash in the container leaves no report in /var/crash"; fi
# the heap's share is the image's, repeated because the script sets the same variable
image=$(sed -n 's/^image=//p' "$qa/oracle/scip-java.sh")
java_options=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$image" | sed -n 's/^JAVA_TOOL_OPTIONS=//p')
if grep -qF -- "JAVA_TOOL_OPTIONS=$java_options " "$qa/oracle/scip-java.sh"; then echo "ok    Java keeps the image's options"
else echo "FAIL  the image's JAVA_TOOL_OPTIONS are '$java_options'"; failed=$((failed + 1)); fi
[ "$failed" -eq 0 ] || { echo "FAIL  scip-java: $failed failures"; exit 1; }
echo "ok    scip-java: ${#names[@]} repositories${small:+ (quick cases only)}"
