class Pool:
    def __init__(self):
        self.used = 0

    def __enter__(self):
        self.used += 1
        return "conn-" + str(self.used)

    def __exit__(self, *args):
        self.used -= 1
