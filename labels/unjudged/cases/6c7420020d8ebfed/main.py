from tasks import Task


def next_up(a, b):
    if a < b:
        return a.name
    return b.name


next_up(Task("mail", 2), Task("backup", 5))
