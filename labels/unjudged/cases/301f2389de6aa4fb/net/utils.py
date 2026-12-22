LOCAL = {"localhost", "127.0.0.1"}


def bypass_proxy(host):
    return host in LOCAL or host.endswith(".local")
