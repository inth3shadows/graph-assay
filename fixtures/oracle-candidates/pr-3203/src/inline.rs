pub mod a {
    pub struct Cache;
    pub trait Open {
        fn open() -> usize {
            1
        }
    }
    impl Open for Cache {}
}

pub mod b {
    pub struct Cache;
    impl Cache {
        pub fn open() -> usize {
            2
        }
    }
}

pub fn through_a() -> usize {
    crate::inline::a::Cache::open()
}

pub fn through_b() -> usize {
    crate::inline::b::Cache::open()
}
