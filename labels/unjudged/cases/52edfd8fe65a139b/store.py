from contextlib import contextmanager


class Store:
    def __init__(self):
        self.rows = []
        self.flushed = 0

    def flush(self):
        self.flushed = len(self.rows)


@contextmanager
def open_store():
    yield Store()
