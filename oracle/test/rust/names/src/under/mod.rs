// A module of the library and, under another name, of the program.
pub fn inner() -> i32 { crate::mine() + deep::down() }
pub mod deep;
fn beside() -> i32 { 3 }
