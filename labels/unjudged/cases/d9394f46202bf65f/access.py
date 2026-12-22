class Allow:
    def __init__(self, users):
        self.users = users

    def __contains__(self, user):
        return user in self.users


class Deny:
    def __init__(self, users):
        self.users = users

    def __contains__(self, user):
        return user in self.users
