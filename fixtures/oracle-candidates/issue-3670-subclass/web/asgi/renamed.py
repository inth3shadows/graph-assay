# web/asgi/renamed.py
import web.app


class AsgiApp(web.app.App):
    def add_route(self, uri, resource):
        return "renamed"
