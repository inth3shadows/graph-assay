# pkg/uses.py
from . import ledger

def real_module_call(row):
    ledger.append(row)              # A  -> NO EDGE          (expected: calls ledger.append)
    return ledger.path()            # B  -> calls, "import"  (correct)

def literal_receiver(vals):
    return ", ".join(vals)          # C  -> no edge          (correct, #1317)

def plain_identifier(out, k):
    out.append(k)                   # D  -> no edge          (correct)

def chained_receiver(d, k, v):
    d.setdefault(k, []).append(v)   # E  -> calls ledger.append, "exact-match"  (FABRICATED)
