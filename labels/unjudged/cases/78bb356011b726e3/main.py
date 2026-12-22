from frames import Frame, opened


def head(name):
    with opened(name) as frame:
        first = frame[0]
    return first


head("prices")
