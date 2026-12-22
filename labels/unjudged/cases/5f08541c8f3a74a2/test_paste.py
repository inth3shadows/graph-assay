from cli import Group

cli = Group()


@cli.command("count")
def test(count):
    return count
