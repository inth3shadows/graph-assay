import typing as t


class First:
    @t.overload
    def get(self, key: int) -> int: ...

    @t.overload
    def get(self, key: str) -> str: ...

    def get(self, key):
        return key


class Second:
    def get(self, key):
        return None


class Stub(t.Protocol):
    @t.overload
    def only(self, key: int) -> int: ...

    @t.overload
    def only(self, key: str) -> str: ...


class Third:
    def only(self, key):
        return None
