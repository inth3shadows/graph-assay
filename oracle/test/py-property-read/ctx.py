from functools import cached_property
from typing import Callable


class Response:
    @property
    def text(self) -> str:
        return "t"

    @cached_property
    def body(self) -> bytes:
        return b"b"

    @property
    def hook(self) -> Callable[[int], int]:
        return abs

    @text.setter
    def text(self, value: str) -> None:
        pass

    def plain(self) -> int:
        return 1
