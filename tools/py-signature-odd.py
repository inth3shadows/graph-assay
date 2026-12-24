# Signatures that are easy to misread, for tools/py-signature-check-test.ts. py-signature-odd.json holds what Python's own
# parser says about them: node tools/py-signature-check.ts --record tools/py-signature-odd.py (Python 3.14 or later). Never run.
def one_line(x=g()): return h()
def compared(x: int == 3 = g(), y: "s" != 1 = h(), z: (a <= b) = 1): pass
def lambdas(x: (lambda p=1: p) = g(), *a, k=lambda *q, r=g(), **s: h(r), **kw): pass
def brackets(x=lambda: (yield), y={1: 2, 3: g()}, z=[i for i in g()][1:2]): pass
def nested_lambda(x=lambda a=lambda b, c=1: b, d=2: a, y=g()): pass
def positional(a, b=g(), /, c=h(), *, d, e=1): pass
def strings(x="a, b=c(", y='),=(', z="""=
)(,"""): return h()
def escaped(x="\"(", y=')\'(', z=g()): pass
def reused(x=f"{d[")"]}", y=g()): pass
def reused_comma(x=f"{", ".join(g())}", y=F"{d["("]}"): pass
def reused_inner(x=f"{'\'}' + d[")"]}", y=fR"{f'{d['}']}' + d[","]}", z=g()): pass
def reused_spec(x=f"{a:{d[")"]}>{w}}", y=f"{{(" "}}", z=f"{ {1: 2}[1]:,}{a!r:)>4}", w=g()): pass
def reused_deep(x=f"{a:{{1: ")"}[1]}}", y=t"{d[a:")"]}", z=RT"\N{d[")"]}", w=g()): pass
def reused_spec_braces(x=f"{a:{w}{{}", y=1): return ("}}" )
def reused_spec_escape(x=f"{a:{w}{{>5}", y=f"{a:x{{1: 2}[1]}{{>{w}}", z=g()): pass
def reused_named(x=f"{a:\N{EM DASH}{{1: ")"}[1]}}", y=rf"{a:\N{w}{{>5}", z=g()): pass
def middle_dot(x·lambda=g(), y=g()): pass
def reused_lines(x=f"{  # )"
        d[","]}", y=f"""{"""(""" + d[")"]}""", z=g()): pass
def reused_spec_quote(x=f"{a:'>5}{d['}'][")"]}", y=f"{a:%H o'clock}", z=g()): pass
def keyword_before(x=1 if"{" in g() else 2, y=[a for a in"f{"], z=h()): pass
def reused_escape(x="\N{EM DASH}(", y=f"\N{EM DASH}{d[")"]}", z=rf"\{d[")"]}\N{a}", w=f"\\{d["("]}", v=g()): pass
def commented(x=g(  # a comment ), =
      ), y=h()): pass
def operators(x=g() if h() else 1, y=not g(), z=1 == 2, w=(a := 3)): return h()
def \
  continued(x=g()): pass
async def coroutine(x=g()): pass
def élambda(élambda=1, lambda_=2, _lambda=g()): pass
def astral(x="𝒳", y=g()): pass
def generic[T: (int, str) = int, *U](x: T = h()) -> g(): pass
class Plain: pass
class Empty(): pass
class Bases(g(), metaclass=h(), k=lambda a, b=1: a): pass
class Generic [T: (int, str) = int, *U] (g()): pass
class Outer(g(
        "a)"), h()):
    def method(self, x=g()): return h()
    class Inner(g()): pass
