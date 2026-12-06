# src/pool.py
class Pool:
    def __init__(self, *args):
        self.args = args

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def request(self, url):
        return url

    def close(self):
        return None


def make_pool() -> Pool:
    return Pool()
