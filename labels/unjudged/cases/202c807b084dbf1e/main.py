from server import Server
from locks import FileLock

server = Server("127.0.0.1", 8000)
lock = FileLock("app.lock")


def fetch():
    with server as (host, port):
        return "http:" + host + ":" + str(port)


fetch()
with lock:
    print(lock.held)
