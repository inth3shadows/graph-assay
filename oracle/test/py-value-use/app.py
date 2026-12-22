def option():
    return 1


def handler():
    return 2


def apply(f, x):
    return f(x)


def double(x):
    return x * 2


def register(f):
    return f


@register
def decorated():
    return 3


def main(runner):
    runner.invoke(handler)
    hooks = [handler, option]
    pair = apply(double, 2), double(2)
    s = f"{option()}"
    table = {"h": handler}
    return hooks, pair, s, table


def more():
    a = (handler  # cb
         # note
         ())
    return a
