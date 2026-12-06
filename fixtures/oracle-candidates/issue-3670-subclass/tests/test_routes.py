# tests/test_routes.py
from web.asgi.app import App


def test_local():
    app = App()
    app.add_route("/", None)


def test_annotated(app: App):
    app.add_route("/", None)


def test_chain():
    App().add_route("/", None)


def test_renamed_subclass():
    from web.asgi.renamed import AsgiApp

    app = AsgiApp()
    app.add_route("/", None)
