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

// a closure on the line after its name
pub fn wrapped() -> i32 {
    let thrice =
        move |n: i32| n * 3;
    let less: fn(i32) -> i32 = |n| n - 1;
    thrice(less(2))
}
// a function handed over, whatever follows it
pub fn tried() -> Option<i32> { Some(Some(1).map(make)?) }
pub fn chained() -> i32 { Some(1).map(make).unwrap_or(0) }
pub fn matched() -> i32 { match Some(1).map(make) { Some(n) => n, None => 0 } }
// `constructor` is a name like any other
impl P { pub fn constructor() -> i32 { 1 } }
impl Q { pub fn constructor() -> i32 { fn deep() -> i32 { 2 } deep() } }
pub fn constructs() -> i32 { P::constructor() + Q::constructor() }
// a path with type arguments, or with its type in `<>`
pub fn qualified(q: &Q) -> i32 { q.parse(<P>::parse(1)) }
pub fn as_trait(p: &dyn Speak) -> i32 { p.name() + <dyn Speak as Speak>::name(p) }
// a module, a macro and a function of one name
pub mod two { macro_rules! two { () => { 2 } } pub(crate) use two; }
pub mod twos { pub fn two(n: i32) -> i32 { n } }
pub fn by_macro() -> i32 { two::two!() }
pub fn by_both() -> i32 { two::two!() + twos::two(1) }
pub fn by_column() -> i32 { two::two!() + twos::two(1) }
// a call without an answer by another name, beside a certain one of a function with the same name
pub use helper as aliased;
pub fn by_alias() -> i32 { #[cfg(windows)] return aliased(); other::helper() }
// a macro call that ends in `;` writes a function with a body
outside::functions!( fn written() { other::helper() } );
pub fn calls_written() -> i32 { written() }

// text that is longer in bytes than in columns, before the place that matters
pub fn narrow() -> &'static str { "ääääääääääääääääääääääääääääääääääääääää" } pub fn wide() -> i32 { other::helper() }
pub fn shaded(d: &Depth) -> (i32, &'static str, i32) { let depth = |n: i32| n; (d.depth(), "ääää", depth(1)) }
// a raw name that is switched off, and a name that another one begins or ends with
#[cfg(windows)]
pub fn r#try() -> i32 { make(1) }
pub fn prefixed() -> i32 { let run = || { fn runner() -> i32 { 1 } make(runner()) }; run() }
pub fn beside() -> i32 { 0 } pub fn suffixed() -> i32 { let n = || make(2); n() }
// a declaration over several lines
pub trait Long {
    fn long(
        &self,
    ) -> i32;
}
pub fn calls_long(l: &dyn Long) -> i32 { l.long() }
// a field right above a method of its name, whose node starts at the comment
pub struct Size { size: usize }
impl Size {
    /// A comment
    /// of two lines.
    pub fn size(&self) -> usize { self.size }
}
pub fn sized(s: &Size) -> usize { s.size() }
// a closure behind `&`
pub fn borrowed() -> i32 { let lent: &dyn Fn([i32; 1], &dyn Iterator<Item = i32>) -> i32 = &|n, _| n[0]; lent([3], &(0..1)) }
// a function with the name of a macro that is defined far above it
pub mod far { pub fn two(n: i32) -> i32 { n } }
pub fn by_far() -> i32 { two::two!() + far::two(1) }
// a parameter is no closure, whatever its function or its closure goes on with
pub fn given(keep: impl Fn(i32) -> bool) -> bool {
    let half = |n: i32| n / 2;
    keep(half(2))
}
pub fn given_too() -> bool { let any = |test: fn(i32) -> &'static str| test(1) != "a" || helper() == 1; any(|_| "b") }
// a closure's name: behind `mut`, behind wide text, before `&mut` and `async`, lines above it; a type alone binds nothing
pub fn counts() -> i32 { let mut seen = 0; let mut count = |n: i32| { seen += n; seen }; count(1) }
pub fn shifted() -> i32 { let _s = "ääääääää"; let größer = |n: i32| n; größer(1) }
pub fn mutable() -> i32 { let mutably = &mut |n: i32| n; mutably(1) }
pub async fn awaited() -> i32 { let later = async |n: i32| n; later(1).await }
pub fn apart() -> i32 {
    let distant =
        // one
        // two
        // three
        // four
        // five
        |n: i32| n;
    distant(1)
}
pub fn unbound() -> i32 { let unset: fn(i32) -> i32; let set = |n: i32| n; unset = set; unset(set(1)) }
// a function handed over, beside a call of it without an answer
pub fn handed_beside() -> Option<i32> { let n = Some(1).map(make); #[cfg(windows)] return Some(make(2)); n }
// a call in a closure whose node has a name that is not in the text
pub fn unnamed(v: Vec<i32>) -> Vec<i32> { let each = |x: i32| make(x); v.into_iter().map(each).collect() }
// the same, on a line that two functions share, of which the first calls what the closure hands over
pub fn calls_it() -> i32 { make(1) } pub fn hands_it() -> Option<i32> { let every = || Some(1).map(make); every() }
// a closure with a raw name, and one that starts too far below its name to be found
pub fn raw_closure() -> i32 { let r#gen = |n: i32| n; r#gen(1) }
pub fn too_far() -> i32 {
    let farther =
        // one
        // two
        // three
        // four
        // five
        // six
        |n: i32| n;
    farther(1)
}
// `self` is a parameter too
pub trait Put: Fn(i32) -> i32 { fn put(self: Box<Self>, n: i32) -> i32 { let double = |x: i32| x * 2; self(double(n)) } }
// closures whose nodes have a name that is not in the text: in a method, in a function inside another, and beside a function with an attribute
impl P { pub fn in_method() -> i32 { let own = |x: i32| make(x); own(1) } }
pub fn outer() -> i32 {
    fn deep_down() -> i32 {
        let within = || make(1);
        within()
    }
    deep_down()
}
#[inline]
pub fn attributed() -> i32 { 0 } pub fn after_it() -> i32 { let held = || make(1); held() }
// a macro and a function of one name on two lines of one caller: a tool can keep one edge for both, with the line of the macro
pub fn by_lines() -> i32 {
    let doubled = two::two!();
    doubled + twos::two(1)
}
// a typed `self` before a closure that is assigned, not bound to it
pub struct Slot(pub fn(i32) -> i32);
impl Slot { pub fn fill(self: &mut Self) { self.0 = |x| make(x); } }
