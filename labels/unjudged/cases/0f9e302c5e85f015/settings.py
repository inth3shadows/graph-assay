class Settings:
    def __init__(self):
        self.values = {}

    def save(self, name):
        self.values["name"] = name
