from results import Result


def report(result):
    if result:
        return "ok"
    return "failed: " + result.error


report(Result(None))
report(Result("timeout"))
