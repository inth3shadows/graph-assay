class Color:
    def __init__(self, rgb):
        self.rgb = rgb

    def __eq__(self, other):
        return self.rgb == other.rgb
