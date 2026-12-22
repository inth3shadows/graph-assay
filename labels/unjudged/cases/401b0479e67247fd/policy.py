class Policy:
    def __init__(self, allowed):
        self.allowed = allowed

    def __contains__(self, action):
        return action in self.allowed


def review(policy, actions):
    denied = []
    for action in actions:
        if action not in policy:
            denied.append(action)
    return denied
