// A module of the library and of the program: `crate` is another one in each, and the index has the file once.
pub fn twice() -> i32 { crate::mine() * 2 + own() }
fn own() -> i32 { 5 }
