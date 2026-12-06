# src/use.py
import re
import threading

from state import current

ready = threading.Event()
PATTERN = re.compile("x")


def imported_module_value(token):
    current.reset(token)


def module_value():
    ready.wait()


def match_from_module_pattern(s):
    m = PATTERN.match(s)
    return m.start()


def match_from_stdlib_function(s):
    m = re.match("x", s)
    return m.start()


def local_value():
    ev = threading.Event()
    ev.wait()
