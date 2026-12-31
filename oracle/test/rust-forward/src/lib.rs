// One place for each rule about Rust (SPEC §1, §2, §4, §5); the case.json files that use it say what each must give.
pub mod other { pub fn helper() -> i32 { 2 } }
pub fn helper() -> i32 { 1 }

// a type's, a variant's and a macro's name is no call
pub struct Point { pub x: i32 }
pub struct Wrap(pub i32);
macro_rules! one { () => { 1 } }
pub fn names() -> i32 { Wrap(1).0 + Point { x: 2 }.x + one!() }

// after `::` the name's own path says which one it is
pub struct P;
pub struct Q;
impl P { pub fn parse(n: i32) -> i32 { n } }
impl Q { pub fn parse(&self, n: i32) -> i32 { n + 1 } }
pub fn by_path(q: &Q) -> i32 { q.parse(P::parse(1)) }

// a call that may be switched off has no answer, beside one of the same name that has
pub fn either() -> i32 { #[cfg(windows)] return helper(); other::helper() }

// a call through a pointer
const POINTER: fn() -> i32 = helper;
pub fn pointer() -> i32 { POINTER() }

// callers: by column on one line, none for functions that share a range, none in switched-off code
pub fn first() -> i32 { helper() } pub fn second() -> i32 { first() }
outside::functions! { fn made() { other::helper() } fn made_too() { first() } }
#[cfg(windows)]
pub fn off() -> i32 { second() }
pub const N: i32 = { const fn inner() -> i32 { 3 } inner() };
pub const fn four() -> i32 { 4 }
pub static FOUR: i32 = four();
pub fn holds_one() -> i32 { const FIVE: i32 = four(); FIVE }

// written as another language writes something else
pub fn again(n: i32) -> i32 { if n == 0 { 0 } else { again(n - 1) } }
pub fn ready() -> bool { true }
pub fn waits() -> i32 {
    if helper() == 1 &&
        ready() {
        return 1;
    }
    0
}
pub fn r#match() -> i32 { 5 }
pub fn raw() -> i32 { r#match() }
pub fn with_types<T: Default>() -> T { T::default() }
pub fn typed() -> i32 { with_types::<(i32, i32)>().0 }
pub fn closure() -> i32 {
    let twice = move |n: i32| n * 2;
    twice(2)
}

// a trait's method, with a body and without
pub trait Speak {
    fn name(&self) -> i32;
    fn hello(&self) -> i32 { self.name() }
}
pub fn speaks(s: &dyn Speak) -> i32 { s.hello() }

// several calls of one name on one line, with a raw name or with type arguments in the path
pub fn r#type(n: i32) -> i32 { n }
impl P { pub fn r#type(n: i32) -> i32 { n } }
impl Q { pub fn r#type(&self, n: i32) -> i32 { n } }
pub fn raw_names(q: &Q) -> i32 { r#type(q.r#type(P::r#type(1))) }
pub struct Any<T>(pub T);
impl<T: Default> Any<T> { pub fn make(_: i32) -> i32 { 0 } }
pub fn make(n: i32) -> i32 { n }
pub fn path_with_types() -> i32 { make(Any::<i32>::make(1)) }
pub fn either_too() -> i32 { let n = other::helper(); #[cfg(windows)] return helper(); n }
pub type Also = P;
pub fn renamed() -> i32 { Also::parse(1) }
const LIMIT: i32 = 3;
pub fn pattern(n: i32) -> i32 { match n { m @ LIMIT => m, _ => 0 } }

// a field, a variable and a function of one name on one line
pub struct Depth { pub depth: i32 }
pub fn deeper(d: &Depth) -> Depth { Depth { depth: d.depth() } }
pub fn nested(d: &Depth) -> i32 { let depth = |n: i32| n * 2; depth(d.depth()) }
pub fn handed() -> i32 { make(Some(1).map_or(0, make)) }
impl Depth { pub fn depth(&self) -> i32 { self.depth } }
pub fn mentioned() -> i32 { let n = other::helper(); #[cfg(windows)] let _f = helper; n }
pub fn r#loop() -> i32 { r#match() }
