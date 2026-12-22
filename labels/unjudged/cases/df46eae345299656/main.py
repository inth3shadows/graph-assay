from commands import Command, Context
from runner import Runner


def greet(ctx):
    return "hi " + ctx.params["name"]


runner = Runner()
cmd = Command("greet", greet)
result = runner.invoke(cmd, {"name": "ada"})
print(result)
