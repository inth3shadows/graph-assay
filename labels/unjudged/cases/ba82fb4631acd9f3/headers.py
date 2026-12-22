class Headers:
    def __init__(self, values):
        self.values = {k.lower(): v for k, v in values.items()}

    def __getitem__(self, name):
        return self.values[name.lower()]
