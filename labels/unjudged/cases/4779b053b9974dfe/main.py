from convert import to_cents
from table import column

ROWS = [["tea ", "4.50"], ["rice ", "3.10"]]
print(column(ROWS, 1, to_cents))
print(column(ROWS, 0, str.strip))
