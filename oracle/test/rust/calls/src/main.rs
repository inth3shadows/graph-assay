// The ways to call a function in Rust, one call of the project per line. `recorded.txt` says what ran (oracle/test/rust-regen.ts).
mod a;
mod b;
use b::{free, Store};
use b::Store as Other;
use std::ops::{Add, Deref};

struct A;
struct B;
impl A { fn run(&self) -> i32 { 1 } }
impl B {
    fn run(&self) -> i32 { 2 }
    fn make() -> Option<B> { Some(B) }
}

// the receiver's type decides
fn two() -> i32 {
    let (a, b) = (A, B);
    let n = a.run();
    n + b.run()
}
fn tuple(p: (A, B)) -> i32 { p.1.run() }
fn destructured(p: (A, B)) -> i32 {
    let (_a, b) = p;
    b.run()
}
fn if_let() -> i32 {
    if let Some(b) = B::make() {
        return b.run();
    }
    0
}
fn unwrapped() -> i32 {
    let b = B::make();
    b.unwrap().run()
}
fn each(all: &[B]) -> i32 {
    let mut n = 0;
    for b in all { n += b.run(); }
    n
}
fn iterated(all: &[B]) -> i32 { all.iter().map(|b| b.run()).sum() }
fn boxed(b: Box<B>) -> i32 { b.run() }
fn matched(b: Option<B>) -> i32 {
    match b {
        Some(x) => x.run(),
        None => 0,
    }
}
struct Pair(A, B);
impl Pair {
    fn first(&self) -> i32 { self.0.run() }
    fn second(&self) -> i32 { self.1.run() }
}

// two files with the same names
fn local() -> i32 {
    let s = Store::new();
    s.go()
}
fn parameter(s: &Store) -> i32 { s.go() }
fn renamed(s: &Other) -> i32 { s.go() }
fn imported() -> i32 { free() }
fn by_path() -> i32 { a::free() }
fn from_the_root() -> i32 {
    let s = crate::a::Store::new();
    s.go()
}
struct Holder { s: Store, t: a::Store }
impl Holder {
    fn field(&self) -> i32 { self.s.go() }
    fn other_field(&self) -> i32 { self.t.go() }
    fn beside(&self, s: &a::Store) -> i32 {
        let _ = s;
        self.s.go()
    }
}

// traits
trait Speak {
    fn name(&self) -> i32;
    fn hello(&self) -> i32 {
        self.name()
    }
}
struct Dog;
struct Cat;
impl Speak for Dog {
    fn name(&self) -> i32 { 1 }
}
impl Speak for Cat {
    fn name(&self) -> i32 { 2 }
    fn hello(&self) -> i32 { 3 }
}
fn implemented(d: &Dog) -> i32 { d.name() }
fn default_method(d: &Dog) -> i32 { d.hello() }
fn overridden(c: &Cat) -> i32 { c.hello() }
fn generic<T: Speak>(t: &T) -> i32 { t.name() }
fn impl_trait(t: impl Speak) -> i32 { t.name() }
fn dynamic(t: &dyn Speak) -> i32 { t.name() }
fn qualified(c: &Cat) -> i32 { <Cat as Speak>::hello(c) }
fn through_the_trait(c: &Cat) -> i32 { Speak::hello(c) }
struct Wrap(Dog);
impl Deref for Wrap {
    type Target = Dog;
    fn deref(&self) -> &Dog { &self.0 }
}
fn dereferenced(w: &Wrap) -> i32 {
    let d = w.deref();
    d.name()
}
struct N(i32);
impl Add for N {
    type Output = N;
    fn add(self, o: N) -> N { N(self.0 + o.0) }
}
fn operator() -> i32 {
    let n = N(1) + N(2);
    n.0
}

// functions as values, macros, closures, functions in functions
fn pointer() -> i32 {
    let f: fn() -> i32 = free;
    f()
}
fn in_a_closure() -> i32 { Some(()).map(|_| free()).unwrap() }
fn by_name() -> i32 { None.unwrap_or_else(free) }
macro_rules! call { ($f:ident) => { $f() }; }
macro_rules! define { ($n:ident) => { fn $n() -> i32 { 9 } }; }
define!(made);
fn named_in_a_macro() -> i32 { call!(free) }
fn formatted() -> String { format!("{}", free()) }
fn of_a_macro() -> i32 { made() }
fn closure() -> i32 {
    let free = || 5;
    free()
}
fn nested() -> i32 {
    fn free() -> i32 { 6 }
    free()
}
fn typed<T: Default>() -> T { T::default() }
fn with_type_arguments() -> i32 {
    typed::<Vec<(i32, fn(i32) -> i32)>>().len() as i32
}
fn r#async() -> i32 { 7 }
fn raw_name() -> i32 { r#async() }

#[path = "../../names/src/across.rs"]
mod across;
fn mine() -> i32 { 1000 }

fn main() {
    let store = Store::new();
    let pair = Pair(A, B);
    let holder = Holder { s: Store, t: a::Store };
    let all = [
        two(),
        tuple((A, B)),
        destructured((A, B)),
        if_let(),
        unwrapped(),
        each(&[B]),
        iterated(&[B]),
        boxed(Box::new(B)),
        matched(Some(B)),
        pair.first(),
        pair.second(),
        local(),
        parameter(&store),
        renamed(&store),
        imported(),
        by_path(),
        from_the_root(),
        holder.field(),
        holder.other_field(),
        holder.beside(&a::Store),
        implemented(&Dog),
        default_method(&Dog),
        overridden(&Cat),
        generic(&Cat),
        impl_trait(Cat),
        dynamic(&Dog),
        qualified(&Cat),
        through_the_trait(&Cat),
        dereferenced(&Wrap(Dog)),
        operator(),
        pointer(),
        in_a_closure(),
        by_name(),
        named_in_a_macro(),
        of_a_macro(),
        closure(),
        nested(),
        with_type_arguments(),
        raw_name(),
        across::home(),
    ];
    let text = formatted();
    assert!(all.len() + text.len() > 0);
}
