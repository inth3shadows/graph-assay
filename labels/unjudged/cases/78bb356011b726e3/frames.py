from contextlib import contextmanager


class Frame:
    def __init__(self, rows):
        self.rows = rows

    def __getitem__(self, i):
        return self.rows[i]


@contextmanager
def opened(name):
    yield Frame([name, "2026"])
