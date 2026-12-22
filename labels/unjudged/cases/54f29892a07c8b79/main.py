from ranges import Span

office_hours = Span(9, 17)


def is_open(hour):
    if hour in office_hours:
        return "open"
    return "closed"


is_open(10)
is_open(20)
