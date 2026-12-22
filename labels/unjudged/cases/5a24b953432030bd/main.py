from streams import TextWrapper


def open_stream(chunks):
    stream = TextWrapper(chunks, encoding="ascii")
    return stream.read()


open_stream([b"one ", b"two"])
