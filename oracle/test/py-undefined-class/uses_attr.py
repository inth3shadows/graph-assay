from attr import ConnectionError


def fail():
    raise ConnectionError("x")
