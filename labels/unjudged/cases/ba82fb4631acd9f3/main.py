from headers import Headers

defaults = {"accept": "text/html"}
headers = Headers({"Host": "example.org"})


def accept():
    return defaults["accept"]


accept()
print(headers["host"])
