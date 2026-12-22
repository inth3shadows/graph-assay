class Headers:
    def __init__(self):
        self.lines = {}

    def __setitem__(self, name, value):
        self.lines[name.title()] = value
