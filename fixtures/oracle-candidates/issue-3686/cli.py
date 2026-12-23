# cli.py
from lib import Argument, Option


def default_value(name: str = Argument("x")):
    return name


def in_body():
    return Option("z")


setting = Option("w")
