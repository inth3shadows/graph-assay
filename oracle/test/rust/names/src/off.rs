// Code that is not compiled where the `#[cfg]` does not stand right before it, or where there is none. In all of it `build`
// means a variable, and rust-analyzer answers with this function.
pub fn build() -> i32 { 1 }

macro_rules! on_windows { ($($text:tt)*) => { #[cfg(windows)] { $($text)* } }; }
macro_rules! through { ($($text:tt)*) => { on_windows! { $($text)* } }; }
pub fn by_a_macro() -> i32 {
    on_windows! { let build = || 5; return build(); }
    build()
}
pub fn by_two_macros() -> i32 {
    through! { let build = || 6; return build(); }
    build()
}
macro_rules! list { ($($(#[$a:meta])* fn $n:ident() $body:block)*) => { $($(#[$a])* pub fn $n() -> i32 $body)* }; }
list! {
    #[cfg(windows)]
    fn first() { let build = || 7; build() }
    fn second() { build() }
}
#[cfg(not(windows))]
list! {
    fn third() { build() }
}
pub fn inner() -> i32 {
    #[allow(dead_code)]
    fn imp() -> i32 { #![cfg(windows)] let build = || 8; build() }
    { #![cfg(windows)] let build = || 9; return build(); }
    build()
}
pub struct Wrapped;
#[attributes::wrap]
impl Wrapped {
    #[cfg(windows)]
    pub fn go(&self) -> i32 { let build = || 10; build() }
    #[cfg(not(windows))]
    pub fn go(&self) -> i32 { build() }
    pub fn after(&self) -> i32 { build() }
}
pub fn removed() -> i32 {
    #[attributes::remove]
    fn imp() -> i32 { let build = || 11; build() }
    build()
}
