from nodes import Node

root = Node(1)
other = Node(1)


def is_root(node):
    return node is root


is_root(other)
print(root == other)
