from fields import Computed


class Order:
    total = Computed(lambda o: o.count * o.price)

    def __init__(self, count, price):
        self.count = count
        self.price = price
