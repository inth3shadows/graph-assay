from base import Document


class Draft(Document):
    def save(self, text):
        self.saved.append("draft: " + text)
