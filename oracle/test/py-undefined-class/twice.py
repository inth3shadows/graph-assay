from errs import ConnectionError
from errs2 import ConnectionError


def fail():
    raise ConnectionError("x")
