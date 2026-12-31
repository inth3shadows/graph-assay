// Functions that share a name in the index, or have none there. `recorded.txt` says what ran (oracle/test/rust-regen.ts).
pub mod across;
pub mod both;
pub mod off;
pub mod other;
pub mod shared;
pub mod through;
pub mod under;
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

// a function in anything but modules and traits, beside one of its name that a macro wrote outside: `other.rs` calls that one
macro_rules! outside_too { () => {
    pub fn in_constant() -> i32 { 7 }
    pub fn in_static() -> i32 { 7 }
    pub fn in_variant() -> i32 { 7 }
    pub fn in_macro() -> i32 { 7 }
    pub fn after_attribute() -> i32 { 7 }
    pub fn in_closure() -> i32 { 7 }
    pub fn on_next_line() -> i32 { 7 }
    pub fn after_brace() -> i32 { 7 }
    pub fn in_wrapped() -> i32 { 7 }
}; }
outside_too!();
pub const CONSTANT: i32 = { const fn in_constant() -> i32 { 70 } in_constant() };
pub static STATIC: i32 = { const fn in_static() -> i32 { 70 } in_static() };
pub enum Variant { One = { const fn in_variant() -> isize { 70 } in_variant() } }
macro_rules! named { ($n:ident, $body:block) => { pub fn $n() -> i32 $body }; }
named!(around, { fn in_macro() -> i32 { 70 } in_macro() });
#[allow(dead_code)] const _: () = { pub fn after_attribute() -> i32 { 70 } };
const _: fn() -> i32 = || { fn in_closure() -> i32 { 70 } in_closure() };
const _: () =
{
    #[allow(dead_code)]
    pub fn on_next_line() -> i32 { 70 }
};
#[allow(dead_code)]
const _: () = { const OPEN: char = '}'; /* } */ const TEXT: &str = "}"; pub fn after_brace() -> i32 { 70 } };
macro_rules! wrapped { ($($text:tt)*) => { #[allow(dead_code)] const _: () = { $($text)* }; }; }
wrapped! { pub fn in_wrapped() -> i32 { 70 } }

// one more call without a caller, in a field's type
pub struct Field { pub four: [u8; four() as usize] }

// behind a `#[cfg]` in a body: in switched-off code rust-analyzer answers without the variables and functions that are off too
pub fn platform() -> i32 {
    #[cfg(not(windows))]
    fn imp() -> i32 { helper() }
    #[cfg(windows)]
    fn imp() -> i32 { helper() + 1 }
    imp()
}
pub fn build() -> i32 { 1 }
pub fn behind_cfg(x: Option<i32>) -> i32 {
    let a = match x {
        #[cfg(windows)]
        Some(build) => build(),
        _ => 1,
    };
    #[cfg(windows)]
    {
        let build = || 5;
        return build();
    }
    #[cfg(windows)]
    fn imp() -> [i32; { 3 }] { [helper(), 0, 0] }
    let b = plain();
    a + b + build()
}

pub fn mine() -> i32 { 1 }

// functions of the C library: the index has their declarations, and another function runs
unsafe extern "C" { fn abs(n: i32) -> i32; }
macro_rules! foreign { ($(fn $n:ident($t:ty) -> $r:ty;)*) => { unsafe extern "C" { $(fn $n(n: $t) -> $r;)* } }; }
foreign! { fn toupper(i32) -> i32; }
pub fn calls_c() -> i32 { unsafe { abs(-1) + toupper(97) } }
pub mod in_rust {
    pub fn abs(n: i32) -> i32 { n }
    pub fn calls_its_own() -> i32 { abs(1) }
}
