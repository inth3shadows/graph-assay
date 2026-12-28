def first():
    class Item:
        def name(self):
            return "first"

    item = Item()
    return item.name()


def second():
    class Item:
        def name(self):
            return "second"

    item = Item()
    return item.name()


def third():
    class Item:
        def name(self):
            return "third"

    item = Item()
    return item.name()


print(first(), second(), third())
