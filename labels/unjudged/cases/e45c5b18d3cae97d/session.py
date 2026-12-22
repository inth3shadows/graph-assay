from tokens import read_token


class Session:
    def __init__(self):
        self.user = None

    def login(self, user):
        self.token = read_token(user)
        self.user = user
