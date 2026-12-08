# test_siblings.py
def test_one():
    class MySchema:
        def dump(self):
            return 1

    s = MySchema()
    return s.dump()


def test_two():
    class MySchema:
        def dump(self):
            return 2

    s = MySchema()
    return s.dump()


def test_three():
    class MySchema:
        def dump(self):
            return 3

    return MySchema().dump()
