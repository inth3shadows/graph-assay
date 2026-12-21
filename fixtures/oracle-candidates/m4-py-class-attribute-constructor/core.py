class Context:
    def __init__(self, command):
        self.command = command


class Command:
    context_class = Context

    def make_context(self):
        return self.context_class(self)

    def direct(self):
        return Context(self)
