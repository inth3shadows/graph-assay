from access import Allow, Deny


def permitted(user):
    allow = Allow({"ada", "lin"})
    deny = Deny({"bob"})
    if user in deny:
        return False
    return user in allow


permitted("ada")
permitted("bob")
