from pages import Pages


def titles(pages):
    out = []
    for page in pages.loaded:
        out.append(page.title())
    return out


p = Pages(["intro", "usage"])
titles(p)
print(list(p))
