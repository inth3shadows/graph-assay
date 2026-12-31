// A file of its own that the library has too, and one that is written while building and is not in the commit.
include!("src/shared.rs");
fn main() {
    assert!(shared() == 1);
    std::fs::write("src/written.rs", "pub fn written() -> i32 { 1 }\n").unwrap();
    println!("cargo:rerun-if-changed=build.rs");
}
