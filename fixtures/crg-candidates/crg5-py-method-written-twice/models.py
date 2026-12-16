class Pool:
    def urlopen(self, url):
        return url


class Other:
    def urlopen(self, url):
        return url


class Maker:
    def make(self) -> Pool:
        return Pool()

    def make(self) -> Other:  # noqa: F811
        return Other()

    def use(self, url):
        conn = self.make()
        return conn.urlopen(url)
