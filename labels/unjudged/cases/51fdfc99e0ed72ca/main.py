from ledger import Ledger

ledger = Ledger({"rent": 900, "food": 250})
amount = ledger.total(["rent", "food"])
print(amount)
