# SPEC §5 `target-not-a-node`: a subject with a class node `Base` and no node for its `__init__` holds the
# constructor as `found` reads it (§2: a class node holds its constructor), so the miss below is not
# target-not-a-node.
class Base:
    def __init__(self, x):
        self.x = x


class Child(Base):
    def __init__(self, x):
        super().__init__(x)
