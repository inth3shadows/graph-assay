from accounts import AdminUser


def create(name, admin):
    if admin:
        return AdminUser(name)
    return None


create("root", True)
