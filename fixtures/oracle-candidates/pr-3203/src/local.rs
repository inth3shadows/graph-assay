pub struct Cache;

pub trait Open {
    fn open() -> usize {
        1
    }
}

impl Open for Cache {}

pub fn build_local() -> usize {
    struct Cache;
    impl Cache {
        pub fn open() -> usize {
            2
        }
    }
    0
}

pub fn through_root() -> usize {
    crate::local::Cache::open()
}
