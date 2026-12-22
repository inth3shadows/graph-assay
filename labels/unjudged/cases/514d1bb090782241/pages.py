class Pages:
    def __init__(self, names):
        self.loaded = names

    def __iter__(self):
        for name in self.loaded:
            yield name + ".html"
