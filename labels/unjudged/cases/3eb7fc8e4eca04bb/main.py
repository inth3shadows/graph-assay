from http_parts import default_headers, merge


def build(url, headers):
    request = dict(
        url=url,
        headers=merge(headers, default_headers()),
    )
    return request


build("/items", {"accept": "text/plain"})
