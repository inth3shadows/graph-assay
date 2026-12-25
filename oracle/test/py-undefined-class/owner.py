from errs import ConnectionError


def outer():
    def inner():
        raise ConnectionError("x")
    return inner


def default(k=ConnectionError("d")):
    return k
