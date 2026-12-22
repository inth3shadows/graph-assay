class Guard:
    def __init__(self):
        self.done = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.done = True
