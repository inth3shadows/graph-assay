from deck import Deck, Hand

deck = Deck(["ace", "king", "ten"])
hand = Hand(deck, 2)
left = len(deck)
print(left)
