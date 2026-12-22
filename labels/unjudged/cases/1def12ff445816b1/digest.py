import hashlib


def sha512_text(text):
    return hashlib.sha512(text.encode()).hexdigest()


def build_header(user, algorithm):
    if algorithm != "SHA-512":
        raise ValueError(algorithm)
    hash_text = sha512_text
    first = hash_text(user + ":realm")
    return "Digest " + first
