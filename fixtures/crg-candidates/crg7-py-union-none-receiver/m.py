from typing import Optional, Union


class Pool:
    def urlopen(self, url):
        return url


class Other:
    def urlopen(self, url):
        return url


def use_pipe(x: Pool | Other, url):
    return x.urlopen(url)


def use_optional(x: Optional[Pool], url):
    if x is not None:
        return x.urlopen(url)


def use_union(x: Union[Pool, None], url):
    if x is not None:
        return x.urlopen(url)
