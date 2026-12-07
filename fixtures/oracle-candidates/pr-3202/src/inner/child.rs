use crate::Plain;

pub fn host() {
    struct ByName;
    impl Plain for ByName {
        fn plain(&self) {}
    }

    struct ByCratePath;
    impl crate::m::Deep for ByCratePath {
        fn deep(&self) {}
    }

    struct BySuper;
    impl super::Sup for BySuper {
        fn sup(&self) {}
    }
}
