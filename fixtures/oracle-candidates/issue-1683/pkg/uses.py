# pkg/uses.py
from . import ledger

def plain_identifier(out, k):
    out.append(k)                   # C: plain ident      -> no edge   (correct)

def chained_receiver(d, k, v):
    d.setdefault(k, []).append(v)   # D: call-expr recv   -> calls ledger.append  WRONG
