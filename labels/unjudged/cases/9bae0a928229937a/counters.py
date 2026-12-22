class Tally:
    def __init__(self):
        self.seen = {}

    def __iadd__(self, word):
        self.seen[word] = self.seen.get(word, 0) + 1
        return self
