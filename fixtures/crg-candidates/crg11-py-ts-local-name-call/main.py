from util import helper


def by_param(helper):
    return helper()


def by_local(fn):
    helper = fn
    return helper()


def by_import():
    return helper()


print(by_param(lambda: "argument"), by_local(lambda: "argument"), by_import())
