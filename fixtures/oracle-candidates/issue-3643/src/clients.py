# src/clients.py
class Client:
    def fetch(self, url):
        return "sync"


class AsyncClient:
    async def fetch(self, url):
        return "async"
