class Upper:
    def __init__(self):
        self.count = 0

    def __call__(self, text):
        self.count += 1
        return text.upper()


def run(step, items):
    out = []
    for item in items:
        out.append(step(item))
    return out
