from typing import overload


class A:
    def __init__(self):
        pass

    def run(self):
        return self

    def put(self, x):
        return self


class B:
    def __init__(self):
        pass

    def run(self):
        return self

    def put(self, x):
        return self


class C:
    def run(self):
        return self


def f(x=0):
    return x


@overload
def g(x: int) -> int: ...
@overload
def g(x: str) -> str: ...
def g(x):
    return x


@overload
def h(x: int) -> int: ...
@overload
def h(x: str) -> str: ...
def h(x):
    return x


def deco(fn):
    return fn


def once():
    return A()


def repeated():
    return A()


def two_calls():
    f(); f()


def five_links():
    f(); f()


def no_columns(a: A, b: B):
    a.run(); b.run()


def columns(a: A, b: B):
    a.run(); b.run()


def both_wrong(a: A, b: B):
    a.run(); b.run()


def one_right_four_wrong(a: A):
    a.run()


def chain(q: A):
    q.put(1).put(2).put(3)


def overloaded():
    return g(1)


def wrong_overload():
    return f(1)


def same_column():
    return A(), A()


def annotated():
    x: A = A()
    return x


def handed_over(fn):
    return fn(f, 2), f(2)


def item(a: A):
    return a[0] + a[1]


@deco
def decorated(x):
    return x


@deco
def decorated_no_column(x):
    return x


@deco
def decorated_wrong(x):
    return x


def wrong_constructor():
    return B()


def other_column(a: A, b: B):
    a.run(); b.run()


def constructed():
    return A()


def listed(a: A, b: B):
    return [a.run, b.run]


def nested(p):
    return A.run(A.put(p, 1))


def second_constructed():
    return A(), A()


def put(q: A):
    return q


def chained_names(q: A):
    return put(q).put(1)


def chain_in_another_order(q: A):
    q.put(1).put(2).put(3)


def chained_and_called(q: A, r: A):
    return put(q).put(1), put(r)


def chained_twice(q: A):
    return put(q).put(1).put(2)


def chained_and_wrong(q: A, r: A):
    return put(q).put(1), put(r)
