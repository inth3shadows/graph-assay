import os

from guard import Guard


def size():
    with open(os.devnull) as f:
        return f.seek(0, 2)


with Guard() as g:
    size()
print(g.done)
