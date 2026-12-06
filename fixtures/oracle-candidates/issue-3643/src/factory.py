# src/factory.py
from clients import AsyncClient


def make_client():
    made = AsyncClient()
    return made
