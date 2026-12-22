from store import open_store


def write(rows):
    with open_store() as store:
        for row in rows:
            store.rows.append(row)
        store.flush()
    return store


write([1, 2])
