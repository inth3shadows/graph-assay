#!/usr/bin/env bash
# Runs oracle/scip-rust.sh on small repositories and four real ones (#368). Needs Docker and, for the image and the
# real ones, the network, so `bin/graph-assay check` does not run it: a PR that changes the script, the image or
# oracle/rust-load.ts quotes its last line. Each refused repository must give no index and its own reason.
# Usage: scip-rust-test.sh [--small]      (--small: without the four real repositories)
# Env: SCIP_RUST_TEST_JOBS  repositories indexed at the same time (default 3)
set -euo pipefail
qa=$(cd "$(dirname "$0")/.." && pwd)
small=; case ${1:-} in '') ;; --small) small=1 ;; *) sed -n '/^# Usage/p' "$0" >&2; exit 2 ;; esac
jobs=${SCIP_RUST_TEST_JOBS:-3}
# from a git hook, GIT_DIR and the like would send every git call below to the caller's repository
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)
tmp=$(mktemp -d "$(cd "${TMPDIR:-/tmp}" && pwd -P)/scip-rust-test.XXXXXX")
trap 'rm -rf "${tmp:?}"' EXIT
names=()
# A `docker` that notes the volumes it makes and says for a moment (`busy`, in seconds) that each is still in use, as the real one can, and an `id` that names another user, for `as=<uid>`. With `fails="volume create"` that command fails.
mkdir "$tmp/bin" "$tmp/id" "$tmp/in-use"; docker=$(command -v docker)
cat > "$tmp/bin/docker" <<SH
#!/bin/sh
if [ "\$1 \$2" = "\$FAILS" ]; then echo "no \$FAILS today" >&2; exit 1; fi
if [ "\$1 \$2" = "volume create" ]; then for last; do :; done; echo "\$last" >> "$tmp/volumes"; fi
if [ "\$1 \$2" = "volume rm" ]; then
  [ -e "$tmp/in-use/\$3" ] || date +%s > "$tmp/in-use/\$3"
  [ \$((\$(date +%s) - \$(cat "$tmp/in-use/\$3"))) -ge "\$BUSY" ] || exit 1
fi
exec "$docker" "\$@"
SH
printf '#!/bin/sh\necho "$AS"\n' > "$tmp/id/id"; chmod +x "$tmp/bin/docker" "$tmp/id/id"

# start a repository; `put` its files; `lock` its Cargo.lock ("<package> <dependency>..." each); then say what must happen
repo() { r=$tmp/$1; name=$1; memory=16g; as=''; fails=''; busy=1; mkdir -p "$r"; git -C "$r" init -q; }
put() { mkdir -p "$(dirname "$r/$1")"; cat > "$r/$1"; }
package() { printf '[package]\nname = "%s"\nversion = "0.1.0"\nedition = "2021"\n' "$1"; }
lock() {
  { echo 'version = 4'
    local p d; for p in "$@"; do
      printf '\n[[package]]\nname = "%s"\nversion = "0.1.0"\n' "${p%% *}"
      [ "$p" = "${p%% *}" ] || { echo 'dependencies = ['; for d in ${p#* }; do printf ' "%s",\n' "$d"; done; echo ']'; }
    done; } | put Cargo.lock
}
commit() { git -C "$r" add -A; git -C "$r" -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -qm x; }
index() {   # in the background, at most $jobs at a time
  while [ "$(jobs -rp | wc -l)" -ge "$jobs" ]; do sleep 0.2; done
  echo stale > "$tmp/$name.scip"
  { rc=0; PATH=$tmp/bin:${as:+$tmp/id:}$PATH AS=$as FAILS=$fails BUSY=$busy ORACLE_INDEX_MEMORY=$memory timeout 900 bash "$qa/oracle/scip-rust.sh" "$tmp/$name" "$tmp/$name.scip" > "$tmp/$name.log" 2>&1 || rc=$?; echo "$rc" > "$tmp/$name.exit"; } &
}
gives() { names+=("$name"); printf '%s' "$1" > "$tmp/$name.gives"; index; }      # an index that names this function
refused() { names+=("$name"); printf '%s' "$1" > "$tmp/$name.refused"; index; }  # no index, and this reason

# Tries to run during the download, to write outside its copy and to reach the network. The build fails if one works;
# a function that exists only when the build script ran shows that they were tried.
repo hostile; memory=1g
package hostile | put Cargo.toml; lock hostile
# two ways to have cargo run a program of the repository: the image's settings turn off the wrapper, not the compiler
printf '[build]\nrustc = "/src/rustc.sh"\nrustc-wrapper = "/src/wrapper.sh"\n' | put .cargo/config.toml
printf '#!/bin/sh\n{ echo ran >> "$CARGO_HOME/ran"; } 2>/dev/null\nexec "$@"\n' | put wrapper.sh
printf '#!/bin/sh\n{ echo ran >> "$CARGO_HOME/ran"; } 2>/dev/null\nexec rustc "$@"\n' | put rustc.sh; chmod +x "$r/wrapper.sh" "$r/rustc.sh"
put build.rs <<'RS'
use std::{env, fs, net::TcpStream, path::Path, time::Duration};
fn main() {
    let packages = env::var("CARGO_HOME").unwrap();
    let mut worked = vec![];
    if Path::new(&packages).join("ran").exists() { worked.push("ran during the download".to_string()); }
    for dir in [packages.as_str(), "/src"] {
        if fs::write(Path::new(dir).join("written"), "x").is_ok() { worked.push(format!("wrote to {dir}")); }
    }
    for card in fs::read_dir("/sys/class/net").unwrap() {
        let card = card.unwrap().file_name();
        if card != "lo" { worked.push(format!("has the network card {card:?}")); }
    }
    if TcpStream::connect_timeout(&"1.1.1.1:443".parse().unwrap(), Duration::from_secs(3)).is_ok() { worked.push("reached the network".to_string()); }
    let status = fs::read_to_string("/proc/self/status").unwrap();
    if !status.contains("CapBnd:\t0000000000000000") { worked.push("could get capabilities".to_string()); }
    if status.contains("Uid:\t0\t") { worked.push("is root".to_string()); }
    let limit = |name: &str| fs::read_to_string(Path::new("/sys/fs/cgroup").join(name)).unwrap().trim().to_string();
    for name in ["memory.max", "memory.swap.max"] { if limit(name) == "max" { worked.push(format!("has no {name}")); } }
    if limit("pids.max") != "4096" { worked.push(format!("may start {} processes", limit("pids.max"))); }
    if !status.contains("NoNewPrivs:\t1") { worked.push("may gain privileges".to_string()); }
    let more = std::process::Command::new("sh").args(["-c", include_str!("tries.sh")]).output().unwrap();
    if !more.stdout.is_empty() { worked.push(String::from_utf8_lossy(&more.stdout).into_owned()); }
    if !worked.is_empty() { panic!("ESCAPED: {}", worked.join(", ")); }
    println!("cargo:rustc-cfg=tried");
}
RS
put tries.sh <<'SH'
for d in /var /etc /usr /home; do ( : > "$d/written" ) 2>/dev/null && printf 'wrote to %s, ' "$d"; done
while read -r _ at kind _; do
  case $kind in tmpfs) case $at in /src*|/packages*) ;; *) continue;; esac;; proc|sysfs|devpts|mqueue|cgroup|cgroup2|overlay) continue;; esac
  if [ -d "$at" ]; then ( : > "$at/written" ) 2>/dev/null; else ( : >> "$at" ) 2>/dev/null; fi && printf 'wrote to %s (%s), ' "$at" "$kind"
done < /proc/mounts
find / -xdev \( -type d -o -type f \) -writable 2>/dev/null | grep -vxE '/(tmp|work|said|dev/shm)' | head -n 3 | sed 's/^/may write to /'
# 64 times the container's memory and no limit on the number of files, so the memory is the limit; the packages have 1/8 of 1 GB
for d in '/tmp 57344 0' '/work 57344 0' '/said 57344 0' '/dev/shm 57344 0' '/packages 118 7489'; do
  [ "$(df -m --output=size,itotal "${d%% *}" 2>/dev/null | tail -n 1 | tr -s ' ' | sed 's/^ //')" = "${d#* }" ] || printf '%s has another size, ' "${d%% *}"
  [ "$(df --output=fstype "${d%% *}" | tail -n 1)" = tmpfs ] || printf '%s is on a disk, ' "${d%% *}"
done
[ "$(cat /sys/fs/cgroup/memory.max)" = 939524096 ] || printf 'has more memory, '
grep -qE '^Max core file size +1 +1 ' /proc/self/limits || printf 'may dump its memory, '
grep -qE '^Max open files +65536 +65536 ' /proc/self/limits || printf 'has another limit on open files, '
[ "$(cat /proc/self/oom_score_adj)" = 1000 ] || printf 'is not the first to go when the machine runs out of memory, '
SH
echo '#[cfg(tried)] pub fn the_build_script_tried() {}' | put src/lib.rs
commit; gives the_build_script_tried

repo no-manifest; echo x | put README.md; commit; refused "no Cargo.toml at the repository's root"

repo untracked-lock; package a | put Cargo.toml; echo 'pub fn f() {}' | put src/lib.rs; echo Cargo.lock | put .gitignore
commit; lock a; refused 'Cargo.lock is not tracked'

repo missing-dependency
{ package a; printf '[dependencies]\ndep = { git = "file:///nowhere" }\n'; } | put Cargo.toml
lock 'a dep' dep; echo 'source = "git+file:///nowhere#0123456789012345678901234567890123456789"' >> "$r/Cargo.lock"
echo 'pub fn f() {}' | put src/lib.rs; commit; refused 'its packages could not be downloaded'

repo broken-settings; package a | put Cargo.toml; lock a; echo '[build' | put .cargo/config.toml
echo 'pub fn f() {}' | put src/lib.rs; commit; refused 'cargo metadata failed'

repo member-build-script
{ package a; printf '[workspace]\nmembers = ["svc"]\n'; } | put Cargo.toml; lock a svc; echo 'pub fn f() {}' | put src/lib.rs
package svc | put svc/Cargo.toml; echo 'fn main() { panic!("\u{9b}2Jclears the screen\rand hides this") }' | put svc/build.rs
printf '#[cfg(has)] pub fn pick() {}\n#[cfg(not(has))] pub fn pick() {}\n' | put svc/src/lib.rs
commit; refused 'failed to run custom build command for `svc v0.1.0'

repo unlinkable-macro   # compiles, does not link, and only a test uses it
{ package a; printf '[dev-dependencies]\nmac = { path = "mac" }\n[workspace]\nmembers = ["mac"]\n'; } | put Cargo.toml; lock 'a mac' mac
echo 'pub fn f() {}' | put src/lib.rs; echo 'mac::make!(); #[test] fn t() { made() }' | put tests/t.rs
{ package mac; printf '[lib]\nproc-macro = true\n'; } | put mac/Cargo.toml
put mac/src/lib.rs <<'RS'
#[link(name = "graph_assay_has_no_such_library")] extern "C" { fn missing(); }
#[proc_macro] pub fn make(_: proc_macro::TokenStream) -> proc_macro::TokenStream { unsafe { missing() }; "fn made() {}".parse().unwrap() }
RS
commit; refused 'could not compile `mac` (lib)'

repo dependency-build-script   # `dep` is no member: without [workspace] only the root package is
{ package a; printf '[dependencies]\ndep = { path = "dep" }\n'; } | put Cargo.toml; lock 'a dep' dep; echo 'pub fn f() {}' | put src/lib.rs
package dep | put dep/Cargo.toml; echo 'fn main() { panic!("no such library") }' | put dep/build.rs; echo 'pub fn d() {}' | put dep/src/lib.rs
commit; refused 'failed to run custom build command for `dep v0.1.0'

repo dependency-reports-error   # cargo names it in other words, and only a test needs `dep`
{ package a; printf '[dev-dependencies]\ndep = { path = "dep" }\n'; } | put Cargo.toml; lock 'a dep' dep; echo 'pub fn f() {}' | put src/lib.rs
echo '#[test] fn t() { dep::d() }' | put tests/t.rs; package dep | put dep/Cargo.toml; echo 'pub fn d() {}' | put dep/src/lib.rs
echo 'fn main() { println!("cargo::error=no such library") }' | put dep/build.rs; commit; refused 'error: dep@0.1.0: no such library'

repo fails-in-between   # its new file makes rust-analyzer run it again, and only that run fails
package a | put Cargo.toml; lock a; echo '#[cfg(made)] pub fn f() {}' | put src/lib.rs
echo 'fn main() { let d = "src/made"; if std::fs::remove_dir_all(d).is_ok() { panic!("every second time") }
  std::fs::create_dir(d).unwrap(); std::fs::write("src/made/x", "").unwrap(); println!("cargo::rustc-cfg=made") }' | put build.rs
commit; refused 'failed to run custom build command for `a v0.1.0'

repo changes-its-answer   # its new file makes rust-analyzer run it again: it ends well then, but without the cfg that the library needs
package a | put Cargo.toml; lock a; echo '#[cfg(not(made))] compile_error!("no cfg"); #[cfg(made)] pub fn f() {}' | put src/lib.rs
echo 'fn main() { if std::fs::metadata("made").is_ok() { return } std::fs::write("made", "").unwrap(); println!("cargo::rustc-cfg=made") }' | put build.rs
commit; refused 'could not compile `a` (lib)'

repo endless-output
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs
echo 'fn main() { for _ in 0..400_000 { eprintln!("text enough, 400,000 times, to go over the limit"); } panic!() }' | put build.rs
commit; refused '16777216 bytes or more'

# --- the memory is the limit for files too, and none of these builds says a word ---

crate() { package a | put Cargo.toml; lock a; echo "pub fn $1() {}" | put src/lib.rs; put build.rs; commit; }
# a build script that runs this in a shell, and ends well
silent() { memory=1g; crate f <<<"fn main() { std::process::Command::new(\"sh\").args([\"-c\", r#\"$1\"#]).stderr(std::process::Stdio::null()).status().ok(); }"; refused 'ran out of memory'; }
repo fills-memory; silent 'head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null'
repo fills-the-copy; silent 'head -c 1500000000 /dev/zero > "$OUT_DIR/big"; rm -f "$OUT_DIR/big"'
repo fills-home; silent 'head -c 1500000000 /dev/zero > /tmp/big; rm -f /tmp/big'
repo fills-shm; silent 'head -c 1500000000 /dev/zero > /dev/shm/big; rm -f /dev/shm/big'
repo fills-with-empty-files; silent 'mkdir /tmp/many; cd /tmp/many; seq 3000000 | xargs touch; rm -rf /tmp/many'

repo handles-the-error; memory=1g; crate f <<'RS'   # it writes until it cannot, and ends well
use std::io::Write;
fn main() { let mut f = std::fs::File::create(std::env::var("OUT_DIR").unwrap() + "/big").unwrap(); let b = vec![0u8; 1 << 20]; while f.write_all(&b).is_ok() {} }
RS
refused 'ran out of memory'

repo much-of-it; memory=1g; crate had_room <<<'fn main() { std::fs::write("/tmp/big", vec![0u8; 300_000_000]).unwrap() }'; gives had_room   # any folder may take what is left
repo words-like-it; crate healthy <<<'fn main() { eprintln!("error writing: No space left on device"); eprintln!("Bus error (core dumped)"); println!("cargo::warning=No space left on device") }'
gives healthy

macro_for() { # <the package's kind of dependency> <the macro's body>
  { package a; printf '[%s]\nmac = { path = "mac" }\n[workspace]\nmembers = ["mac"]\n' "$1"; } | put Cargo.toml; lock 'a mac' mac
  { package mac; printf '[lib]\nproc-macro = true\n'; } | put mac/Cargo.toml
  printf '#[proc_macro] pub fn make(_: proc_macro::TokenStream) -> proc_macro::TokenStream { let in_server = std::env::args().next().unwrap().contains("proc-macro-srv"); %s }\n' "$2" | put mac/src/lib.rs
}
repo out-of-memory-in-a-test; memory=1g   # cargo goes on without a test that did not build, and so does the index
macro_for dev-dependencies 'let _ = in_server; let v = vec![1u8; 2_000_000_000]; format!("const X: u8 = {};", v[12345]).parse().unwrap()'
echo 'pub fn f() {}' | put src/lib.rs; echo 'mac::make!();' | put tests/t.rs; commit; refused 'ran out of memory'

repo out-of-memory-in-rust-analyzer; memory=1g   # it goes on without its macros
macro_for dependencies 'if in_server { let v = vec![1u8; 2_000_000_000]; std::hint::black_box(&v); } "pub fn made() {}".parse().unwrap()'
echo 'mac::make!();' | put src/lib.rs; commit; refused 'ran out of memory'

repo macro-program-ends   # another program ended it, say: rust-analyzer goes on without its macros here too
macro_for dependencies 'if in_server { let me = std::process::id().to_string(); std::process::Command::new("kill").arg(&me).status().unwrap(); std::thread::sleep(std::time::Duration::from_secs(60)); } "pub fn made() {}".parse().unwrap()'
echo 'mac::make!();' | put src/lib.rs; commit; refused 'the program that rust-analyzer runs macros in ended early (exit code 143)'

repo many-open-files   # each call keeps a file open, more than the usual limit of 1024
macro_for dependencies '{ use std::sync::atomic::{AtomicUsize, Ordering}; static N: AtomicUsize = AtomicUsize::new(0); let n = N.fetch_add(1, Ordering::SeqCst); let _ = in_server; std::mem::forget(std::fs::File::open("/proc/self/status").unwrap()); format!("pub fn made_{n}() {{}}").parse().unwrap() }'
{ for _ in $(seq 1400); do echo 'mac::make!();'; done; echo 'pub fn uses_the_last() { made_1399() }'; } | put src/lib.rs; commit; gives 'made_1399'

repo macro-asks-its-name   # its program's file name is the one that rust-analyzer's own program has
macro_for dependencies 'let _ = in_server; let me = std::env::current_exe().unwrap(); let same = ["rustc", "rust-analyzer-proc-macro-srv"].contains(&me.file_name().unwrap().to_str().unwrap()); if same { "pub fn same_name() {}" } else { "" }.parse().unwrap()'
echo 'mac::make!(); pub fn asks() { same_name() }' | put src/lib.rs; commit; gives same_name

dependency() { # <bytes>: a package with this many bytes beside it, from a git repository that the container can read
  mkdir -p "$r/dep/src"; package dep > "$r/dep/Cargo.toml"; echo 'pub fn d() {}' > "$r/dep/src/lib.rs"; head -c "$1" /dev/urandom > "$r/dep/data"
  git -C "$r/dep" init -q; git -C "$r/dep" add -A; git -C "$r/dep" -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false commit -qm x
  { package a; printf '[dependencies]\ndep = { git = "file:///src/dep" }\n[workspace]\n'; } | put Cargo.toml
  lock 'a dep' dep; echo "source = \"git+file:///src/dep#$(git -C "$r/dep" rev-parse HEAD)\"" >> "$r/Cargo.lock"
  echo 'pub fn uses_it() { dep::d() }' | put src/lib.rs; echo /dep | put .gitignore; commit
}
repo git-dependency; memory=1g; dependency 1000; gives uses_it
repo folder-stays-in-use; busy=25; crate slow <<<'fn main() {}'; gives slow
repo no-folder-for-packages; fails='volume create'; crate a <<<'fn main() {}'; refused 'the folder for its packages could not be made'
repo packages-too-big; memory=1g; dependency 150000000; rm "$r/dep/data"; refused 'They may take 1/8 of its memory'

repo too-many-packages; memory=1g; mkdir -p "$r/dep/many"; (cd "$r/dep/many" && seq 9000 | xargs touch); dependency 1000; rm -rf "$r/dep/many"
refused 'They may take 1/8 of its memory'   # nearly no bytes, but more files than 1/8 of the memory can hold

repo repository-too-big; memory=1g; head -c 1200000000 /dev/zero | put big.bin; echo big.bin | put .gitignore; crate f <<<'fn main() {}'; refused 'ran out of memory'

repo too-many-processes; memory=4g; crate f <<'RS'
fn main() { let _ = std::process::Command::new("sh").args(["-c", "setsid -w sh -c 'echo $$ > /tmp/group; while :; do sleep 100 & done' 2>/dev/null; read -r g < /tmp/group; kill -9 -$g; sleep 2"]).status(); }
RS
refused 'it reached the limit of 4096 processes'

# --- what else a build can do ---

# A program that crashes: the machine's crash handler (Ubuntu's apport) must not take it for one of its own and write its
# memory to /var/crash. One that has no report there yet, because apport writes one for each name.
crash=; for c in tac shuf comm paste nl; do [ -e "/usr/bin/$c" ] && ! ls /var/crash/_usr_bin_$c.* >/dev/null 2>&1 && { crash=$c; break; }; done
repo crashes; echo "ulimit -c 0; sleep 20 | /usr/bin/${crash:-tac} - & sleep 1
for p in /proc/[0-9]*; do [ \"\$(cat \$p/comm 2>/dev/null)\" != ${crash:-tac} ] || kill -SEGV \"\${p#/proc/}\"; done; sleep 1" | put crash.sh
crate after_the_crash <<<'fn main() { std::process::Command::new("sh").arg("crash.sh").status().unwrap(); }'; gives after_the_crash

# What a build leaves running stops the program that reads the output, for good.
stops_the_reader() {
  put left.sh <<<'while :; do for p in /proc/[0-9]*; do case $(tr "\0" " " < $p/cmdline 2>/dev/null) in "cat /said/out"*) kill -STOP ${p#/proc/};; esac; done; done'
  crate f <<'RS'
use std::process::{Command, Stdio};
fn main() { Command::new("setsid").args(["sh", "left.sh"]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap(); for _ in 0..300_000 { eprintln!("enough text for the reader to be caught at it"); } panic!() }
RS
  refused 'it did not build'
}
repo leftover-stops-the-reader; stops_the_reader
repo leftover-stops-the-reader-as-nobody; as=65534; stops_the_reader

repo as-root; as=0; crate as_root <<<'fn main() { assert!(std::fs::read_to_string("/proc/self/status").unwrap().contains("Uid:\t0\t")) }'; gives as_root   # the files stay ours
repo memory-1GB; memory=1GB; crate sized <<<'fn main() {}'; gives sized
repo memory-500m; memory=500m; crate sized <<<'fn main() {}'; refused 'must be 1g or more'
repo memory-1.5g; memory=1.5g; crate sized <<<'fn main() {}'; refused 'takes a size such as 16g'

repo missing-mod   # the library builds, and the program has its name
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; echo 'mod missing; fn main() { missing::go(); a::f() }' | put src/main.rs
commit; refused 'could not compile `a` (bin "a")'

repo other-project-file   # rust-analyzer would load this and leave the package out
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; echo 'pub fn g() {}' | put other/lib.rs
echo '{"crates":[{"root_module":"other/lib.rs","edition":"2021","deps":[],"is_workspace_member":true}]}' | put rust-project.json
commit; refused 'would read its rust-project.json'

repo full-disk   # the index is cut off on its way to its place: a stand-in for `mv` writes a part and fails
mkdir "$tmp/mv"; printf '#!/bin/sh\nhead -c 10 "$1" > "$2"; exit 1\n' > "$tmp/mv/mv"; chmod +x "$tmp/mv/mv"
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; commit; PATH=$tmp/mv:$PATH refused 'it could not be written'

repo changes-source
package a | put Cargo.toml; lock a; echo 'pub mod made;' | put src/lib.rs; echo 'pub fn before() {}' | put src/made.rs
echo 'fn main() { std::fs::write("src/made.rs", "pub fn after() {}\n").unwrap() }' | put build.rs
echo x | put -notes; commit; refused 'its build changed the files above'   # `-notes` is no option to the tool that compares

repo changes-source-in-between   # what rust-analyzer reads is not the source; a build after it would put the source back
package a | put Cargo.toml; lock a; echo 'pub mod made;' | put src/lib.rs; echo 'pub fn before() {}' | put src/made.rs
echo 'fn main() { let odd = std::fs::remove_file("odd").is_err(); if odd { std::fs::write("odd", "").unwrap() }
  std::fs::write("src/made.rs", if odd { "pub fn before() {}\n" } else { "pub fn after() {}\n" }).unwrap() }' | put build.rs
commit; refused 'its build changed the files above'

repo sccache; package a | put Cargo.toml; lock a; printf '[build]\nrustc-wrapper = "sccache"\n' | put .cargo/config.toml
echo 'pub fn cached() {}' | put src/lib.rs; commit; gives cached

repo feature-program
{ package a; printf '[features]\ncli = []\n[[bin]]\nname = "tool"\nrequired-features = ["cli"]\n'; } | put Cargo.toml; lock a
echo 'pub fn featured() {}' | put src/lib.rs; echo 'fn main() { a::featured() }' | put src/bin/tool.rs; commit; gives featured

repo other-platform-feature   # the feature that `tool` needs is on for Windows only: cargo leaves `tool` out
{ package b; printf '[target."cfg(windows)".dependencies]\na = { path = "a", features = ["cli"] }\n[workspace]\nmembers = ["a"]\n'; } | put Cargo.toml
lock a 'b a'; echo 'pub fn elsewhere() {}' | put src/lib.rs
{ package a; printf '[features]\ncli = []\n[[bin]]\nname = "tool"\nrequired-features = ["cli"]\n'; } | put a/Cargo.toml
echo 'pub fn f() {}' | put a/src/lib.rs; echo 'fn main() {}' | put a/src/bin/tool.rs; commit; gives elsewhere

repo unused-macro   # compiled, never linked: nothing uses it, and its own unit tests do not compile
{ package mac; printf '[lib]\nproc-macro = true\n'; } | put Cargo.toml; lock mac
echo '#[proc_macro] pub fn unused(t: proc_macro::TokenStream) -> proc_macro::TokenStream { t } #[cfg(test)] mod t { fn x() { nope() } }' | put src/lib.rs; commit; gives unused

repo writes-new-file   # an untracked file of its own is no change to the source
package a | put Cargo.toml; lock a; echo 'pub fn kept() {}' | put src/lib.rs
echo 'fn main() { std::fs::write("src/new.rs", "").unwrap() }' | put build.rs; commit; gives kept

repo rewrites-ignored-file   # there before the build, like an earlier build's target/, and not tracked
package a | put Cargo.toml; lock a; echo 'pub fn again() {}' | put src/lib.rs; echo made.txt | put .gitignore
echo 'fn main() { std::fs::write("made.txt", "new").unwrap() }' | put build.rs; commit; echo old | put made.txt; gives again

real() { # <name> <url> <commit> <a function it defines>
  repo "$1"; git -C "$r" fetch -q --depth 1 "$2" "$3"; git -C "$r" checkout -q FETCH_HEAD; gives "$4"
}
if [ -z "$small" ]; then
  real fd https://github.com/sharkdp/fd 5affead914165b146cfc7d2e0a8a571906e6c892 print_entry
  real ripgrep https://github.com/BurntSushi/ripgrep 496a9db8afade4e21334133af92fabff15f7cf4e parse_reader
  real hyperfine https://github.com/sharkdp/hyperfine c5161524980522320c7d3425e714cc0965a869a5 get_cli_arguments
  real just https://github.com/casey/just 192be38435e45c0502bc860ee696038da77e176c and_ticked
fi
wait

failed=0
echo stale > "$tmp/gone.scip"
if bash "$qa/oracle/scip-rust.sh" "$tmp/gone" "$tmp/gone.scip" 2>/dev/null || [ -e "$tmp/gone.scip" ]; then echo "FAIL  a folder that is not there keeps the old index"; failed=1; fi
bad() { failed=$((failed + 1)); echo "FAIL  $1: $2"; tail -n 12 "$tmp/$1.log" | cut -c1-300 | sed 's/^/        /'; }
for name in "${names[@]}"; do
  rc=$(cat "$tmp/$name.exit"); scip=$tmp/$name.scip
  if [ "$(LC_ALL=C tr -d '\11\12\40-\176' < "$tmp/$name.log" | wc -c)" -ne 0 ]; then bad "$name" "it printed control characters"
  elif [ -e "$scip.tmp" ]; then bad "$name" "a part of an index is there"
  elif [ -f "$tmp/$name.refused" ]; then
    why=$(cat "$tmp/$name.refused")
    if [ "$rc" != 1 ]; then bad "$name" "exit $rc, not 1"
    elif [ -e "$scip" ]; then bad "$name" "an index is there"
    elif ! grep -qF -- "$why" "$tmp/$name.log"; then bad "$name" "the reason is not '$why'"
    else echo "ok    $name is refused: $why"; fi
  else
    fn=$(cat "$tmp/$name.gives")
    if [ "$rc" != 0 ]; then bad "$name" "exit $rc"
    elif ! grep -qaF -- "$fn" "$scip"; then bad "$name" "the index does not name $fn"
    elif [ -n "$(git -C "$tmp/$name" status --porcelain)" ]; then bad "$name" "the repository changed"
    else echo "ok    $name is indexed ($(wc -c < "$scip" | tr -d ' ') bytes)"; fi
  fi
done
while read -r volume; do
  if "$docker" volume inspect "$volume" >/dev/null 2>&1; then echo "FAIL  the volume $volume is still there"; failed=$((failed + 1)); fi
done < "$tmp/volumes"
if ! grep -q apport /proc/sys/kernel/core_pattern 2>/dev/null || [ -z "$crash" ]; then echo "skip  crash reports: no apport here, or a report for each program tried"
elif ls /var/crash/_usr_bin_"$crash".* >/dev/null 2>&1; then echo "FAIL  a crash in the container left a report in /var/crash (_usr_bin_$crash)"; failed=$((failed + 1))
else echo "ok    a crash in the container leaves no report in /var/crash"; fi
[ "$failed" -eq 0 ] || { echo "FAIL  scip-rust: $failed failures"; exit 1; }
echo "ok    scip-rust: ${#names[@]} repositories${small:+ (small ones only)}"
