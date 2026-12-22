from checks import is_ready as _ready


def submit(job):
    if not _ready(job):
        return "queued"
    return "sent"


submit({"size": 0})
submit({"size": 3})
