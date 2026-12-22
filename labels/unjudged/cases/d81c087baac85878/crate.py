class Crate:
    def __init__(self, bottles):
        self.bottles = bottles

    def __len__(self):
        return self.bottles * 2
