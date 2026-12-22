class Context:
    def __init__(self, params):
        self.params = params

    def invoke(self, callback):
        return callback(self)


class Command:
    def __init__(self, name, callback):
        self.name = name
        self.callback = callback

    def invoke(self, ctx):
        return ctx.invoke(self.callback)
