from hooks import Hook


def install(hooks):
    hook = Hook("save")
    hooks.append(hook)
    return hook


hooks = []
install(hooks)
print(hooks[0]("a.txt"))
