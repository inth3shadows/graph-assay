class Document:
    def __init__(self, name):
        self.name = name
        self.saved = []

    def save(self, text):
        self.saved.append(text)
