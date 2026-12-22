from cli import Group

cli = Group()


@cli.command("echo")
def test(p, e):
    return p or e
