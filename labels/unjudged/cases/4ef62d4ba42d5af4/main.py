from cache import Cache


def evict(cache, key):
    del cache[key]
    return len(cache.entries)


c = Cache({"a": 1, "b": 2})
evict(c, "a")
