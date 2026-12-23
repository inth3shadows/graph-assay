# cli.py
from typing import Annotated

from lib import Option


def annotated(name: Annotated[str, Option()] = "y"):
    return name


def in_body():
    return Option("z")


setting = Option("w")
