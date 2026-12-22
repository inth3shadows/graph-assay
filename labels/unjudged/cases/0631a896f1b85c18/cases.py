class CaseInsensitive:
    def __init__(self, values):
        self.store = {k.lower(): v for k, v in values.items()}

    def __getitem__(self, key):
        return self.store[key.lower()]

    def __delitem__(self, key):
        self.store.pop(key.lower())
