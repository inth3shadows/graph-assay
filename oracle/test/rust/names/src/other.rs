// Calls from another file: the index gives these no range.
pub fn from_another_file() -> i32 {
    let n = crate::plain();
    n + crate::written_default()
}
pub fn a_local_one_elsewhere() -> i32 { crate::helper() }
pub fn one_in_a_block() -> i32 { crate::hidden() }
pub fn of_a_macro() -> i32 { crate::made() }
