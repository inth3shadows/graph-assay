from hooks import Hook


hooks = {"save": Hook("save"), "load": Hook("load")}
hook = hooks["save"]
print(hook("a.txt"))
