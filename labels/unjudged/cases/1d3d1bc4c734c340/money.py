class Money:
    def __init__(self, cents, currency):
        self.cents = cents
        self.currency = currency

    def __add__(self, other):
        if other.currency != self.currency:
            raise ValueError(other.currency)
        return Money(self.cents + other.cents, self.currency)
