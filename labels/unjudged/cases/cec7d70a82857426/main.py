from catalog import price_of

BASKET = [("tea", 2), ("rice", 1)]


def total(basket):
    prices = [
        price_of(name) * count
        for name, count in basket
    ]
    return sum(prices)


total(BASKET)
