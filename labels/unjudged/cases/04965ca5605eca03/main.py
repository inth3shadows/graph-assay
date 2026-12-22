from match import Match


def describe(match):
    if match is not None:
        return match.text
    return "none"


describe(Match("ab"))
describe(None)
print(bool(Match("")))
