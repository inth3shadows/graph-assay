import time


class Timer:
    def __init__(self):
        self.laps = []

    def __enter__(self):
        self.start = time.monotonic()
        return self

    def __exit__(self, *args):
        self.laps.append(time.monotonic() - self.start)
