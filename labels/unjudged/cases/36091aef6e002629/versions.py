class Version:
    def __init__(self, text):
        self.parts = [int(p) for p in text.split(".")]
        while self.parts and self.parts[-1] == 0:
            self.parts.pop()

    def __eq__(self, other):
        return self.parts == other.parts
