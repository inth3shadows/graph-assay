class Row:
    def __init__(self, cells):
        self.cells = cells

    def __getitem__(self, i):
        return self.cells[i]


class Sheet:
    def __init__(self, rows):
        self.rows = [Row(r) for r in rows]

    def __getitem__(self, i):
        return self.rows[i]
