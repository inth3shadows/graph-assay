import readers


def import_file(name, text):
    load = readers.read_csv
    rows = load(text)
    return {name: rows}


import_file("prices", "a,1\nb,2")
