// Procedural macros for `names/src/off.rs` and `names/src/through.rs`.
use proc_macro::{Delimiter, Group, TokenStream, TokenTree};

/// Puts each function's body in a block of the macro's own, as `#[async_trait]` does: the index then gives a function the range of
/// the whole item.
#[proc_macro_attribute]
pub fn wrap(_: TokenStream, item: TokenStream) -> TokenStream { bodies(item, &mut false) }
fn bodies(tokens: TokenStream, of_function: &mut bool) -> TokenStream {
    tokens.into_iter().map(|token| match token {
        TokenTree::Group(g) if g.delimiter() == Delimiter::Brace => {
            if std::mem::take(of_function) { return TokenTree::Group(Group::new(Delimiter::Brace, TokenTree::Group(g).into())); }
            let mut group = Group::new(Delimiter::Brace, bodies(g.stream(), of_function));
            group.set_span(g.span());
            TokenTree::Group(group)
        }
        token => {
            if token.to_string() == "fn" { *of_function = true; }
            token
        }
    }).collect()
}

/// Leaves the item out, as `#[rustversion::before(1.0)]` does.
#[proc_macro_attribute]
pub fn remove(_: TokenStream, _: TokenStream) -> TokenStream { TokenStream::new() }

fn text(code: &str) -> TokenStream { code.parse().unwrap() }
fn block(tokens: TokenStream) -> TokenStream { TokenTree::Group(Group::new(Delimiter::Brace, tokens)).into() }

/// `on_windows! { a }` is `#[cfg(windows)] { a }`.
#[proc_macro]
pub fn on_windows(tokens: TokenStream) -> TokenStream { [text("#[cfg(windows)]"), block(tokens)].into_iter().collect() }

/// Keeps the function and switches its body off, before a body of its own.
#[proc_macro_attribute]
pub fn in_block(_: TokenStream, item: TokenStream) -> TokenStream {
    let mut tokens: Vec<TokenTree> = item.into_iter().collect();
    let Some(TokenTree::Group(body)) = tokens.pop() else { panic!("no body") };
    let new = [text("#[cfg(windows)] return"), block(body.stream()), text("; #[cfg(not(windows))] { 6 }")].into_iter().collect();
    tokens.into_iter().chain(block(new)).collect()
}

/// Puts the item where nothing can call it.
#[proc_macro_attribute]
pub fn hide(_: TokenStream, item: TokenStream) -> TokenStream { [text("#[allow(dead_code)] const _: () ="), block(item), text(";")].into_iter().collect() }
