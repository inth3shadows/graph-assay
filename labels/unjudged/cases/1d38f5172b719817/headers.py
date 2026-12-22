class Headers:
    def __init__(self, pairs):
        self.store = {k.lower(): v for k, v in pairs}

    def __getitem__(self, name):
        return self.store[name.lower()]
