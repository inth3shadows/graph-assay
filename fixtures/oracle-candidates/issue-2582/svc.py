# svc.py
from base import GenericCRUDService


class SceneService(GenericCRUDService):
    def purge(self):
        return 1


_svc = SceneService()


def delete_scene(obj):
    _svc.delete(obj)          # line 13


def delete_local(obj):
    svc = SceneService()
    svc.delete(obj)           # line 18


def purge_scene():
    _svc.purge()              # line 22
