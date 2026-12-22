from net.utils import bypass_proxy


def pick(host, proxies):
    if bypass_proxy(host):
        return None
    return proxies.get("http")


pick("localhost", {"http": "p:3128"})
pick("example.org", {"http": "p:3128"})
