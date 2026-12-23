# cli.py
from typing import Annotated

from lib import Argument, Option


def default_value(name: str = Argument("x")):
    return name


def annotated(name: Annotated[str, Option()] = "y"):
    return name


def in_body():
    return Option("z")


setting = Option("w")
