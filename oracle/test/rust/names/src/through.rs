// What a macro of the project gets: it can write that twice, leave it out or change it, and the index has one answer for each name.
pub struct Csv;
pub struct Json;
impl Csv { pub fn write(&self) -> i32 { 1 } }
impl Json { pub fn write(&self) -> i32 { 2 } }
pub enum Any { Csv(Csv), Json(Json) }
macro_rules! each { ($any:expr, $w:ident => $call:expr) => { match $any { Any::Csv($w) => $call, Any::Json($w) => $call } }; }
impl Any {
    pub fn write(&self) -> i32 { each!(self, w => w.write()) }
}
pub fn by_type() -> i32 {
    let first = Any::Csv(Csv).write();
    first + Any::Json(Json).write()
}
fn chosen() -> i32 { 1 }
macro_rules! when { ($on:meta, $($text:tt)*) => { #[$on] { $($text)* } }; }
use when as only_when;
pub fn hidden_cfg() -> i32 {
    when! { cfg(windows), let chosen = || 5; return chosen(); }
    only_when! { cfg(windows), let chosen = || 5; return chosen(); }
    attributes::on_windows! { let chosen = || 5; return chosen(); }
    chosen()
}
pub fn in_a_function() -> i32 {
    macro_rules! twice { ($e:expr) => { $e + $e }; }
    twice!(chosen())
}
#[attributes::in_block]
pub fn kept() -> i32 { let chosen = || 5; chosen() }
#[cfg_attr(not(windows), attributes::in_block)]
pub fn kept_too() -> i32 { let chosen = || 5; chosen() }
#[attributes::hide]
pub fn moved() -> i32 { 70 }
macro_rules! outside { () => { pub fn moved() -> i32 { 7 } }; }
outside!();
#[cfg(windows)]
pub fn passed() -> i32 { None.unwrap_or_else(chosen) }
