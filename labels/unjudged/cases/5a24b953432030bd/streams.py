class TextWrapper:
    def __init__(self, chunks, encoding):
        self.chunks = chunks
        self.encoding = encoding

    def read(self):
        return b"".join(self.chunks).decode(self.encoding)
