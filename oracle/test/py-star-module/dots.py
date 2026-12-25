from impl import *
import other


class Sink:
    def send(self): ...


rebound = other.rebound
LOW = 1.
wrapped = other.rebound


def dots():
    return rebound()


def number():
    return wrapped()
