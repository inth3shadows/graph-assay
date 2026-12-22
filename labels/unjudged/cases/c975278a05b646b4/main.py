from os.path import join as glue

from names import join


def location(root, name):
    full = glue(root, "data", name)
    return full


location("/srv", "a.csv")
join(["a", "b"])
