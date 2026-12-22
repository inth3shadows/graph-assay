from readers import Reader


def text_of(source):
    if isinstance(source, Reader):
        return source.text
    return str(source)


text_of(Reader("abc"))
text_of(12)
