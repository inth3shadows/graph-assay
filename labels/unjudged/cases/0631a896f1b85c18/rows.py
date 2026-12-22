class Row:
    def __init__(self, cells):
        self.cells = cells

    def __getitem__(self, i):
        return self.cells[i]
