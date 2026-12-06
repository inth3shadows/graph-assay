# src/use.py
from store import Store

ext = Store()


def module_get(key):
    return ext.get(key)


def module_fetch(key):
    return ext.fetch(key)


def local_get(key):
    s = Store()
    return s.get(key)
