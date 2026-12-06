# web/asgi/app.py
import web.app


class App(web.app.App):
    def add_route(self, uri, resource):
        return "asgi"
