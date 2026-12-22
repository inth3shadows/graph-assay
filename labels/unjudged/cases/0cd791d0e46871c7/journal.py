class Journal:
    def __init__(self):
        self.lines = []

    def __setitem__(self, kind, value):
        self.lines.append((kind, value))
