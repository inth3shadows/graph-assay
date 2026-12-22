from headers import Headers

h = Headers([("Accept", "text/html")])


def wants_html(headers):
    return headers["accept"] == "text/html"


wants_html(h)
