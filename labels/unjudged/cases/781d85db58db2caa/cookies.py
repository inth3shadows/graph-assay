class CookieJar:
    def __init__(self):
        self.cookies = []

    def __setitem__(self, name, value):
        self.cookies.append((name, value))

    def header(self):
        return "; ".join(n + "=" + v for n, v in self.cookies)
