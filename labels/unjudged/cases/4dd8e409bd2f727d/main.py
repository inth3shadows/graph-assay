from locks import Lock

lock = Lock()


def update(items, value):
    for i in range(len(items)):
        with lock:
            items[i] += value
    return items


update([1, 2], 5)
