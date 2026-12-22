from board import Board
from journal import Journal

board = Board(3)
journal = Journal()
board[1] = "x"
journal["move"] = 1
print(board.cells)
