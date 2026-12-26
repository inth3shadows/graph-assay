from errs import ConnectionError
from errs import ConnectionError as Renamed


def both():
    def inside():
        raise ConnectionError("a")
    inside()
    raise ConnectionError("b")


def given(e=ConnectionError("a")):
    raise ConnectionError("b")


def caught():
    try:
        raise ConnectionError("a")
    except ConnectionError:
        return None


class Held:
    kept = ConnectionError("a")

    def __init__(self):
        super().__init__()
        self.err = ConnectionError("a")


def renamed():
    def plain():
        raise ConnectionError("a")
    plain()
    raise Renamed("b")


LAST = ConnectionError("z")
