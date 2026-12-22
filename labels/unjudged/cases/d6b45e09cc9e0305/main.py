from grid import Row, Sheet

sheet = Sheet([["a", "b"], ["c", "d"]])


def corner(s):
    row = s[1]
    return row.cells[0]


corner(sheet)
