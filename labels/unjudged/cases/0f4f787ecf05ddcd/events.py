LOG = []


def dispatch(kind, body):
    LOG.append((kind, body))
    return len(LOG)
