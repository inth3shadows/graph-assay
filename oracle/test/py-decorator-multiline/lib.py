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
