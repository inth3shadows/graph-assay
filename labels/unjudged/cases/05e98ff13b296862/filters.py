class Prefix:
    def __init__(self, text):
        self.text = text

    def __call__(self, value):
        return value.startswith(self.text)


class Longer:
    def __init__(self, n):
        self.n = n

    def __call__(self, value):
        return len(value) > self.n
