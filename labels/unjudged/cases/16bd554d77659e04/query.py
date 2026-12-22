class Query:
    def __init__(self, rows):
        self.rows = rows

    def where(self, field, value):
        return Query([r for r in self.rows if r[field] == value])

    def order_by(self, field):
        return Query(sorted(self.rows, key=lambda r: r[field]))

    def all(self):
        return self.rows
