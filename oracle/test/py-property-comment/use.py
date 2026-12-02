from ctx import Box


def reads(b: Box) -> int:
    return b.size + b.width
