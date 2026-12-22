from shelf import Shelf

shelf = Shelf(["dune", "emma"])
titles = []
for book in shelf:
    titles.append(book.title())
print(len(shelf), titles)
