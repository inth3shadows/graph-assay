class Index:
    def __init__(self, pages):
        self.pages = pages

    def __getitem__(self, word):
        return self.pages.get(word, [])
