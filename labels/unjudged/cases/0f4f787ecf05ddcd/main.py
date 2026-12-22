from events import dispatch


def on_message(message):
    kind, body = message.split(":", 1)
    return dispatch(kind, body)


on_message("chat:hello")
