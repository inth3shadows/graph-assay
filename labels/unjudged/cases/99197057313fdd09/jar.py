class Jar:
    def __init__(self, cookies):
        self.cookies = cookies

    def __iter__(self):
        return iter(self.cookies)
