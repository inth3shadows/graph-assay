mod common;
#[test]
fn uses_the_helper() {
    let n = common::setup();
    assert!(n == 1);
}
