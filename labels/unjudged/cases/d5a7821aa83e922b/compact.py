def dumps(record):
    return ";".join(k + "=" + str(v) for k, v in record.items())
