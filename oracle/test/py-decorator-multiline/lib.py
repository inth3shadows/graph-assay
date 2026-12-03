# SPEC §4 overload set and §5 `skip-property-read` read the decorators above a def, and a decorator
# may span lines (`@deprecated(\n  "...",\n)`): `@overload` and `@property` above one still count.
from typing import Union, overload


def deprecated(msg):
    def wrap(f):
        return f
    return wrap


@overload
@deprecated(
    "use g",
)
def f(x: int) -> int: ...
@overload
def f(x: str) -> str: ...
def f(x: Union[int, str]) -> Union[int, str]:
    return x


class C:
    @property
    @deprecated(
        "old",
    )
    def size(self) -> int:
        return 1


@overload
@deprecated("smile :)")
@deprecated("a")
def g(x: int) -> int: ...
@overload  # see foo)
def g(x: str) -> str: ...
def g(x: Union[int, str]) -> Union[int, str]:
    return x


class D:
    @property
    @deprecated("(")
    def width(self) -> int:
        return 1


@overload
@deprecated(
    """use h instead (
    of this""",
)
def h(x: int) -> int: ...
@overload
def h(x: str) -> str: ...
def h(x: Union[int, str]) -> Union[int, str]:
    return x


# Review round 4: a stub docstring ending in "@overload" right above the implementation is no decorator.
@overload
def m(x: int) -> int:
    """Stub.
    @overload"""
def m(x: Union[int, str]) -> Union[int, str]:
    return x
