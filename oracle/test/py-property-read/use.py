from ctx import Response


def reads(r: Response) -> str:
    return r.text


def reads_cached(r: Response) -> bytes:
    return r.body


def calls_hook(r: Response) -> int:
    return r.hook(1)


def calls_plain(r: Response) -> int:
    return r.plain()
