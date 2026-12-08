# test_shadow.py
from models import UserSchema


def test_local_class():
    class UserSchema:
        def dump(self):
            return "local"

    return UserSchema().dump()
