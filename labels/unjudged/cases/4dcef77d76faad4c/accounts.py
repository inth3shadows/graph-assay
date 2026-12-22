class User:
    def __init__(self, name):
        self.name = name
        self.groups = []

    def join(self, group):
        self.groups.append(group)


class AdminUser(User):
    def can_delete(self):
        return True
