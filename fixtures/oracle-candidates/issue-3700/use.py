from pkg.routers import CompiledRouter, LocalAlias
from pkg import DefaultRouter


def direct():
    r = CompiledRouter()
    r.add_route("/")


def alias_same_module():
    r = LocalAlias()
    r.add_route("/")


def alias_via_package():
    r = DefaultRouter()
    r.add_route("/")


SameFileAlias = CompiledRouter


def alias_same_file():
    r = SameFileAlias()
    r.add_route("/")
