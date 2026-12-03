from lib import C, D, f, g, h, m


def calls():
    return f(1)


def reads(c: C):
    return c.size


def calls_g():
    return g(1)


def reads_d(d: D):
    return d.width


def calls_h():
    return h(1)


def calls_m():
    return m(1)
