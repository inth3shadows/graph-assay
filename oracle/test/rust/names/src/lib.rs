// Functions that share a name in the index, or have none there. `recorded.txt` says what ran (oracle/test/rust-regen.ts).
pub mod other;
pub mod shared;
pub mod written;

pub fn helper() -> i32 { 1 }
pub fn plain() -> i32 { helper() }
pub fn both() -> i32 {
    fn helper() -> i32 { 100 }
    let n = helper();
    let m = self::helper();
    n + m + crate::helper()
}
pub fn wraps_the_outer() -> i32 {
    fn helper() -> i32 {
        crate::helper()
    }
    helper()
}
pub fn two_blocks(first: bool) -> i32 {
    if first {
        fn pick() -> i32 { 1 }
        pick()
    } else {
        fn pick() -> i32 { 2 }
        pick()
    }
}
pub fn walk(n: i32) -> i32 {
    fn walk(n: i32) -> i32 {
        if n == 0 { return 0; }
        walk(n - 1)
    }
    walk(n)
}
pub fn local_type() -> i32 {
    struct S;
    impl S { fn go(&self) -> i32 { 1 } }
    S.go()
}
pub fn other_local_type() -> i32 {
    struct S;
    impl S { fn go(&self) -> i32 { 2 } }
    S.go()
}

// written by a macro
macro_rules! make { ($n:ident) => { pub fn $n() -> i32 { 3 } }; }
make!(made);
pub fn uses_made() -> i32 { made() }
macro_rules! in_function { () => { fn helper() -> i32 { 9 } }; }
pub fn uses_one_of_a_macro() -> i32 {
    in_function!();
    helper()
}
macro_rules! several { ($a:ident, $b:ident) => { pub fn $a() -> i32 { helper() } pub fn $b() -> i32 { fn $a() -> i32 { 60 } $a() } }; }
several!(twin, outer);
pub fn uses_twin() -> i32 { twin() }

// written by `#[derive]`, beside a written one of the same name
#[derive(Clone, Default)]
pub struct Derived { pub n: i32 }
pub fn derived() -> i32 {
    let d = Derived::default();
    d.clone().n
}
pub struct Config { pub n: i32 }
impl Default for Config {
    fn default() -> Config { Config { n: 1 } }
}
pub fn written_default() -> i32 { Config::default().n }
pub fn derived_default() -> i32 {
    #[derive(Default)]
    struct Config { n: i32 }
    Config::default().n
}
const _: () = {
    #[allow(dead_code)]
    pub fn hidden() -> i32 { 70 }
};
macro_rules! outside { () => { pub fn hidden() -> i32 { 7 } }; }
outside!();

// where a call has no caller
#[cfg(windows)]
pub fn switched_off() -> i32 { helper() }
pub const fn four() -> i32 { 4 }
pub const FOUR: i32 = four();
pub static LAZY: std::sync::LazyLock<i32> = std::sync::LazyLock::new(|| helper());

pub fn shared_file() -> i32 { shared::shared() }
pub fn written_file() -> i32 { written::written() }
