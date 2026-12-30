// Two attribute macros, for `names/src/off.rs`.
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
