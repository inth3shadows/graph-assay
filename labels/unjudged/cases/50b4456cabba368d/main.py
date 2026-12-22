from shapes import Point


def on_axis(p):
    return p.x == 0


on_axis(Point(0, 3))
print(Point(1, 2) == Point(1, 2))
