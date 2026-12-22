from tree import walk_tree

TREE = {"src": {"app": {}, "lib": {}}, "docs": {}}


def listing(tree):
    names = walk_tree(tree)
    out = []
    for depth, name in names:
        out.append("  " * depth + name)
    return out


listing(TREE)
