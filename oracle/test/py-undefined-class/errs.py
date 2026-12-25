"""Classes named like Python's own."""


class ConnectionError(Exception):
    def __init__(self, text):
        self.text = text


class Event:
    pass
