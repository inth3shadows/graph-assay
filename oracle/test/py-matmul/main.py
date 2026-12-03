# SPEC §4: `@` opens a decorator only at the start of a line; `w @ proj(1)` is matrix
# multiplication and `proj(1)` an ordinary call, in the headline.
def proj(x):
    return x


def deco(f):
    return f


@deco
def wrapped():
    return 1


class W:
    def __matmul__(self, other):
        return other


w = W()
y = w @ proj(1)
z = proj(2)
