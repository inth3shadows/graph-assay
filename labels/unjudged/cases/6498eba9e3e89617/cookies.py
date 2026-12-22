class Jar:
    def __init__(self, values):
        self.values = values

    def __getitem__(self, name):
        return self.values[name]

    def __setitem__(self, name, value):
        self.values[name] = value
