class Lazy:
    def __init__(self, name):
        self.name = name

    def __getattr__(self, attr):
        if attr.startswith("_"):
            raise AttributeError(attr)
        return attr + " of " + self.name
