class Lock:
    def __init__(self):
        self.uses = 0

    def __enter__(self):
        self.uses += 1

    def __exit__(self, *args):
        pass
