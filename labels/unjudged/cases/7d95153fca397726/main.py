from errors import DecodeError as BodyDecodeError


def decode(body):
    if not body.startswith("{"):
        raise BodyDecodeError("not an object: " + body)
    return body


try:
    decode("[]")
except ValueError as e:
    print(e)
