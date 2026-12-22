from jar import Jar


def names(jar):
    out = []
    for cookie in jar:
        out.append(cookie["name"])
    return out


names(Jar([{"name": "a"}, {"name": "b"}]))
