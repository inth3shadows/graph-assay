class Doubler:
    def __init__(self, factor):
        self.factor = factor

    def __call__(self, value):
        return value * self.factor


class Joiner:
    def __init__(self, sep):
        self.sep = sep

    def __call__(self, parts):
        return self.sep.join(parts)
