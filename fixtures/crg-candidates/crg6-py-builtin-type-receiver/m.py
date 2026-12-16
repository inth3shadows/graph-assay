from typing import Type


class Pool:
    @classmethod
    def create(cls):
        return cls()


class Other:
    @classmethod
    def create(cls):
        return cls()


def use_typing(cls: Type[Pool]):
    return cls.create()


def use_builtin(cls: type[Pool]):
    return cls.create()
