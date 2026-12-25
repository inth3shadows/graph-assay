"""Names that impl.py has too."""


def unrelated():
    return 2


def helper():
    return 2


def rebound():
    return 2


class Box:
    def helper(self):
        return 2
