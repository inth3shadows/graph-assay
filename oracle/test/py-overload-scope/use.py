from ctx import First, Stub


def right(a: First) -> None:
    a.get(1)


def wrong(a: First) -> None:
    a.get(2)


def no_impl(s: Stub) -> None:
    s.only(1)
