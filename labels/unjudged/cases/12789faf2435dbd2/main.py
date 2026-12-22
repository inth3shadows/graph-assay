from params import Doubler, Joiner

double = Doubler(2)
join = Joiner("-")
value = double(21)
print(join(["a", str(value)]))
