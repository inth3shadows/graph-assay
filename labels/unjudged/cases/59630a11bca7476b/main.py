from batch import Batch


def split(rows, size):
    batch = Batch(rows[:size])
    rest = len(rows) - size
    return batch, rest


b, rest = split([1, 2, 3], 2)
print(len(b), rest)
