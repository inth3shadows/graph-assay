# src/use.py
from pool import Pool, make_pool


def constructor():
    with Pool() as p:
        p.request("/")


def factory():
    with make_pool() as p:
        p.request("/")


def wrapped_header():
    with Pool(
        "host", 80
    ) as p:
        p.request("/")


def nested_function():
    with Pool() as p:

        def go():
            p.request("/")

        go()


def builtin_named():
    with Pool() as p:
        p.close()


def assigned():
    p = make_pool()
    p.request("/")
    p.close()

    def go():
        p.request("/")

    go()
