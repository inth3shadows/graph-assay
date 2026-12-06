# src/service.py
from pools import ConnectionPool


class Service:
    def make_pool(self) -> ConnectionPool:
        return ConnectionPool()

    def run(self):
        pool = self.make_pool()
        return pool.acquire()

    def run_other_name(self):
        p = self.make_pool()
        return p.acquire()


def make_pool() -> ConnectionPool:
    return ConnectionPool()


def run_function_helper():
    pool = make_pool()
    return pool.acquire()
