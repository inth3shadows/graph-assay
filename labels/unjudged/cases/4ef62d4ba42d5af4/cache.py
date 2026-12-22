class Cache:
    def __init__(self, entries):
        self.entries = dict(entries)
        self.dropped = []

    def __delitem__(self, key):
        self.dropped.append(self.entries.pop(key))
