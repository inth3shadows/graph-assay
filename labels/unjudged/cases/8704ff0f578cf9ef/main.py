from timing import Timer


def measure(work):
    timer = Timer()
    with timer:
        work()
    return timer.laps


measure(lambda: sum(range(10)))
