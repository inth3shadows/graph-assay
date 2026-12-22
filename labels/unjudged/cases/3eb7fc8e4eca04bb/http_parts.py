def default_headers():
    return {"accept": "text/html", "connection": "keep-alive"}


def merge(given, defaults):
    return {**defaults, **given}
