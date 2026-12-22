import os

from archive import Archive


def read_empty():
    f = open(os.devnull)
    text = f.read()
    f.close()
    return text


read_empty()
Archive().open("2024")
