from base import Base

def gc(store: Base, ids):
    return store.fetch(ids)
