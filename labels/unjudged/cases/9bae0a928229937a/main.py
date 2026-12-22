from counters import Tally


def count(words):
    tally = Tally()
    for w in words:
        tally += w
    return tally.seen


count(["a", "b", "a"])
