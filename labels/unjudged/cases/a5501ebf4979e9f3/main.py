import json

import compact


def encode(record):
    text = json.dumps(record)
    return text.encode()


encode({"id": 1})
compact.dumps({"id": 1})
