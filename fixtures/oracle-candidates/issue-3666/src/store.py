# src/store.py
class Store:
    def get(self, key):
        return key

    def fetch(self, key):
        return key


shared = Store()


def same_file_get(key):
    return shared.get(key)
