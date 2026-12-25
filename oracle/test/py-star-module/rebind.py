from impl import *
from other import rebound
(LOW, HIGH) = (1, 2)

wrapped = staticmethod(wrapped)
first = late()


class Local:
    def helper(self):
        return 0

    def go(self):
        return helper()


def late():
    return 4


def go():
    return rebound()


def go2():
    return wrapped()


def go3():
    return apply(passed), passed()


def apply(f):
    return f
