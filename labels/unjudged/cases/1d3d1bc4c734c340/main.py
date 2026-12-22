from money import Money

price = Money(1250, "EUR")
shipping = Money(400, "EUR")
total = price + shipping
print(total.cents)
