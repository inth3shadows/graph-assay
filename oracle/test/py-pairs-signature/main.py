def g(*a, **k): return object
def h(): return 1
def option(x=None): return x
def inline(x=g()): return h()
def multi(
    a: int = 1,
    b=option(
        g(),
    ),
    *, cb=lambda p, q=g(): h(),
) -> int:
    return h()
class Base(g()):
    pass
class Keyed(metaclass=option(type)):
    size = h()
    def method(self, n=g(), m=option("a, b=c(")):
        return h()
def outer():
    def inner(v=g()):
        return h()
    class Local(g()):
        pass
    return inner()
inline(); multi(); multi.__kwdefaults__["cb"](1); Keyed().method(); outer()
