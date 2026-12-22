class Match:
    def __init__(self, text):
        self.text = text

    def __bool__(self):
        return self.text != ""
