class ReferenceError(ValueError):
    pass


def fail():
    raise ReferenceError("x")
