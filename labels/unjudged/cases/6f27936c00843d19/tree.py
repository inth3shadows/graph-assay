def walk_tree(node, depth=0):
    for name, child in node.items():
        yield depth, name
        yield from walk_tree(child, depth + 1)
