from commands import Context


class Runner:
    def __init__(self):
        self.runs = 0

    def invoke(self, command, params):
        self.runs += 1
        return command.invoke(Context(params))
