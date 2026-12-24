def g(): return 1
d = {"(": 1}
def nested_quotes(a=f"{d["("]}", b=g()): return b
nested_quotes()
