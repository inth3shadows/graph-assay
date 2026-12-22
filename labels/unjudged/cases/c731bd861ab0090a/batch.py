class Batch:
    def __init__(self, rows):
        self.rows = rows

    def __len__(self):
        return len(self.rows)
