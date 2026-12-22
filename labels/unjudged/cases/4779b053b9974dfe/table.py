def column(rows, index, convert):
    out = []
    for row in rows:
        value = convert(row[index])
        out.append(value)
    return out
