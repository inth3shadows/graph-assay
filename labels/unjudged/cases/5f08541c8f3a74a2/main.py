from cli import Group

cli = Group()


@cli.command("paste")
def paste_command(left):
    return left + 1


print(cli.run("paste", 4))
