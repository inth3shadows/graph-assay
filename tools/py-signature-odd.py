# Signatures that are easy to misread, for tools/py-signature-check-test.ts. py-signature-odd.json holds what Python's own
# parser says about them: node tools/py-signature-check.ts --record tools/py-signature-odd.py (Python 3.13 or later). Never run.
def one_line(x=g()): return h()
def compared(x: int == 3 = g(), y: "s" != 1 = h(), z: (a <= b) = 1): pass
def lambdas(x: (lambda p=1: p) = g(), *a, k=lambda *q, r=g(), **s: h(r), **kw): pass
def brackets(x=lambda: (yield), y={1: 2, 3: g()}, z=[i for i in g()][1:2]): pass
def nested_lambda(x=lambda a=lambda b, c=1: b, d=2: a, y=g()): pass
def positional(a, b=g(), /, c=h(), *, d, e=1): pass
def strings(x="a, b=c(", y='),=(', z="""=
)(,"""): return h()
def escaped(x="\"(", y=')\'(', z=g()): pass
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
