def run(run=None):
    return run()


def use():
    return run(None)


def outer():
    def inner():
        return 1
    return inner()
