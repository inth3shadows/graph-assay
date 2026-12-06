# pkg/sessions.py
class Session:
    def fetch(self, url):
        return url


def session() -> Session:
    return Session()
