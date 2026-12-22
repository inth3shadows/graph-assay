from filters import Longer, Prefix

starts = Prefix("ab")
longer = Longer(3)
hit = starts("abc")
print(hit, longer("abcd"))
