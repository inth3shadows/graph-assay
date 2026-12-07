class Base:
    def __init__(self):
        self.ready = True

    def fetch(self, ids):
        raise NotImplementedError("backend")

    def close(self):
        return None

    @staticmethod
    def make(ids):
        return ids

    @classmethod
    def load(cls, ids):
        return cls()

    @classmethod
    # a comment between the decorator and the def
    def build(cls):
        return cls()

    @property
    def label(self):
        return "base"
