from models import Draft

draft = Draft("notes")
draft.save("first line")
print(draft.saved)
