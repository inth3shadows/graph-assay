import asyncio

import errs2
from errs import ConnectionError, Event


def fail():
    raise ConnectionError("x")


def wait():
    return asyncio.Event()


def to_init():
    raise ConnectionError("x")


def to_errs2():
    raise ConnectionError("x")
