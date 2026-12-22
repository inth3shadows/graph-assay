class FileLock:
    def __init__(self, path):
        self.path = path
        self.held = False

    def __enter__(self):
        self.held = True
        return self

    def __exit__(self, *args):
        self.held = False
