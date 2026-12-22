class Deck:
    def __init__(self, cards):
        self.cards = cards

    def __len__(self):
        return len(self.cards)


class Hand:
    def __init__(self, deck, n):
        self.cards = [deck.cards.pop() for _ in range(n)]

    def __len__(self):
        return len(self.cards)
