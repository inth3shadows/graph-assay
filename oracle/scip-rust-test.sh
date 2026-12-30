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

# start a repository; `put` its files; `lock` its Cargo.lock ("<package> <dependency>..." each); then say what must happen
repo() { r=$tmp/$1; name=$1; memory=16g; mkdir -p "$r"; git -C "$r" init -q; }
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
  { rc=0; ORACLE_INDEX_MEMORY=$memory bash "$qa/oracle/scip-rust.sh" "$tmp/$name" "$tmp/$name.scip" > "$tmp/$name.log" 2>&1 || rc=$?; echo "$rc" > "$tmp/$name.exit"; } &
}
gives() { names+=("$name"); printf '%s' "$1" > "$tmp/$name.gives"; index; }      # an index that names this function
refused() { names+=("$name"); printf '%s' "$1" > "$tmp/$name.refused"; index; }  # no index, and this reason

# Tries to run during the download, to write outside its copy and to reach the network. The build fails if one works;
# a function that exists only when the build script ran shows that they were tried.
repo hostile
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
    if !worked.is_empty() { panic!("ESCAPED: {}", worked.join(", ")); }
    println!("cargo:rustc-cfg=tried");
}
RS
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

repo out-of-memory; memory=1g   # and the build script hides it
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs
echo 'fn main() { std::process::Command::new("sh").args(["-c", "head -c 3000000000 /dev/zero | tail -c 2000000000 > /dev/null"]).status().ok(); }' | put build.rs
commit; refused 'It had 1g of memory'

repo memory-1.5g; memory=1.5g; package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; commit; refused 'takes a size such as 16g'

repo missing-mod   # the library builds, and the program has its name
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; echo 'mod missing; fn main() { missing::go(); a::f() }' | put src/main.rs
commit; refused 'could not compile `a` (bin "a")'

repo other-project-file   # rust-analyzer would load this and leave the package out
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; echo 'pub fn g() {}' | put other/lib.rs
echo '{"crates":[{"root_module":"other/lib.rs","edition":"2021","deps":[],"is_workspace_member":true}]}' | put rust-project.json
commit; refused 'would read its rust-project.json'

repo full-disk   # the index is cut off on its way to its place: a stand-in for `mv` writes a part and fails
mkdir "$tmp/bin"; printf '#!/bin/sh\nhead -c 10 "$1" > "$2"; exit 1\n' > "$tmp/bin/mv"; chmod +x "$tmp/bin/mv"
package a | put Cargo.toml; lock a; echo 'pub fn f() {}' | put src/lib.rs; commit; PATH=$tmp/bin:$PATH refused 'it could not be written'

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
mkdir "$tmp/id"; printf '#!/bin/sh\necho 0\n' > "$tmp/id/id"; chmod +x "$tmp/id/id"   # stands for root
if said=$(PATH=$tmp/id:$PATH bash "$qa/oracle/scip-rust.sh" "$tmp/sccache" "$tmp/root.scip" 2>&1) || [ "${said#*ordinary user}" = "$said" ]; then echo "FAIL  root can run it: $said"; failed=1; fi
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
[ "$failed" -eq 0 ] || { echo "FAIL  scip-rust: $failed failures"; exit 1; }
echo "ok    scip-rust: ${#names[@]} repositories${small:+ (small ones only)}"
