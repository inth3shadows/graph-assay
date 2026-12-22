from pool import Pool
from txn import Transaction

pool = Pool()


def work():
    with pool as conn:
        return conn


work()
with Transaction() as t:
    print(t.open)
