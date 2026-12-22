from cases import CaseInsensitive

d = CaseInsensitive({"Spam": 1, "Eggs": 2})


def drop(key):
    del d[key]
    return d["eggs"]


drop("sPAM")
