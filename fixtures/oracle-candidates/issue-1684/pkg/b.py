# pkg/b.py
from .a import Alpha


def quoted(o: "Alpha"):
    return o.render()      # -> NO EDGE

def bare(o: Alpha):
    return o.render()      # -> calls Alpha.render (pkg/a.py:6)
