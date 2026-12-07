from base import Base

class Mid(Base):
    def helper(self):
        return 1

class Leaf(Mid):
    def __init__(self):
        super().__init__()

    def fetch(self, ids):
        return ids

    @staticmethod
    def make(ids):
        return list(ids)

    @classmethod
    def load(cls, ids):
        return cls()

    def build(self):
        return self

    @property
    def label(self):
        return "leaf"

class Direct(Base):
    def fetch(self, ids):
        return list(ids)

class Refined(Direct):
    def fetch(self, ids):
        return sorted(ids)

class Unrelated:
    def fetch(self, ids):
        return []
