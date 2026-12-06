# use.py
import pkg
from pkg import URL, session
from pkg.urls import URL as DirectURL
from pkg.sessions import session as direct_session


def via_attr():
    url = pkg.URL()
    return url.join("a")


def via_package():
    url = URL()
    return url.join("a")


def via_module():
    url = DirectURL()
    return url.join("a")


def factory_via_package():
    s = session()
    return s.fetch("a")


def factory_via_module():
    s = direct_session()
    return s.fetch("a")
