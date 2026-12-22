class Ledger:
    def __init__(self, entries):
        self.entries = entries

    def __getitem__(self, name):
        return self.entries[name]

    def total(self, names):
        amount = 0
        for name in names:
            amount += self[name]
        return amount
