class Offset:
    def __init__(self, n):
        self.n = n

    def __add__(self, other):
        return Offset(self.n + other)

    def __radd__(self, other):
        return other + self.n
