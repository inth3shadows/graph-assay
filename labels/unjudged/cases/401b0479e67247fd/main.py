from policy import Policy, review

policy = Policy({"read", "list"})
denied = review(policy, ["read", "drop"])
print(denied)
