# src/svc.py
from base import Base


class _Private(Base):
    pass


class Public(Base):
    pass


_private = _Private()
public = Public()


def via_private(key):
    return _private.restore(key)


def via_public(key):
    return public.restore(key)


def via_private_local(key):
    p = _Private()
    return p.restore(key)
