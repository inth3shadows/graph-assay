class Plain: pass
def g(*a): return Plain
def h(): return 1
def first[T](x=g()): return h()
class Second[T](g()):
    pass
first()
