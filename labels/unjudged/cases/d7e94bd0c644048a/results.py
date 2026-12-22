class Result:
    def __init__(self, error):
        self.error = error

    def __bool__(self):
        return self.error is None
