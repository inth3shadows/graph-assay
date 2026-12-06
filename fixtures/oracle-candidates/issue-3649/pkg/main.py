# pkg/main.py
from .util import helper


def by_param(helper):
    return helper()


def by_default(helper=None):
    return helper()


def by_local(fn):
    helper = fn
    return helper()


def by_loop(fns):
    for helper in fns:
        helper()


def by_import():
    return helper()
