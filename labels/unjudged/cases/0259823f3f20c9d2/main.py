from match import Match


def collect(match, found):
    found.append(match)
    return found


found = collect(Match("ab"), [])
print(found[0].text, bool(Match("")))
