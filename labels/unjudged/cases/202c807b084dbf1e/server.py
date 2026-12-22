class Server:
    def __init__(self, host, port):
        self.address = (host, port)
        self.running = False

    def __enter__(self):
        self.running = True
        return self.address

    def __exit__(self, *args):
        self.running = False
