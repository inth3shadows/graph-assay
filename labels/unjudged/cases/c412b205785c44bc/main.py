from keys import by_length


def longest(words):
    ordered = sorted(words, key=by_length)
    return ordered[-1]


longest(["fig", "banana", "pear"])
