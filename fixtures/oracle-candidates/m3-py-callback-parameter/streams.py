def is_reader(stream):
    return hasattr(stream, "read")


def pick(stream, check):
    return stream if check(stream) else None


def pick_reader(stream):
    return pick(stream, is_reader)


def direct(stream):
    return is_reader(stream)
