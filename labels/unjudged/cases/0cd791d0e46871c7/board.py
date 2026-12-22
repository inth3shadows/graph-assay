class Board:
    def __init__(self, n):
        self.cells = [None] * n

    def __setitem__(self, i, mark):
        self.cells[i] = mark
