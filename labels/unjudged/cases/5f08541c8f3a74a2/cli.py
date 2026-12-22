class Group:
    def __init__(self):
        self.commands = {}

    def command(self, name):
        def add(fn):
            self.commands[name] = fn
            return fn
        return add

    def run(self, name, *args):
        return self.commands[name](*args)
