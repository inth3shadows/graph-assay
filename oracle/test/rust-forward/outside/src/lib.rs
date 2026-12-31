// A package that the project uses: oracle/test/rust-regen.ts leaves it out of the index, as one from crates.io is.
/// Writes each function anew, so the index gives all of them the range of the whole macro call.
#[macro_export]
macro_rules! functions { ($(fn $n:ident() $body:block)*) => { $(pub fn $n() -> i32 $body)* }; }
