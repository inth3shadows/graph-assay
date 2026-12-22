from versions import Version


def same(a, b):
    return Version(a) == Version(b)


same("1.2", "1.2.0")
