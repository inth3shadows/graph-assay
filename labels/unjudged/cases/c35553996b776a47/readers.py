def read_csv(text):
    return [line.split(",") for line in text.splitlines()]


def read_pairs(text):
    return dict(line.split("=") for line in text.splitlines())
