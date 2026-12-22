class App:
    def __init__(self, debug):
        self.debug = debug
        self.plugins = []

    def load_plugins(self, names):
        self.plugins.extend(names)


def create_app(debug):
    return App(debug)
