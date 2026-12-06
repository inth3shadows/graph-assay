# src/use.py
from clients import AsyncClient
from factory import make_client as imported_make


def make_client():
    made = AsyncClient()
    return made


def make_client_direct():
    return AsyncClient()


async def returns_local():
    client = make_client()
    await client.fetch("u")


async def returns_local_other_name():
    c = make_client()
    await c.fetch("u")


async def imported_returns_local():
    client = imported_make()
    await client.fetch("u")


async def returns_constructor():
    client = make_client_direct()
    await client.fetch("u")
