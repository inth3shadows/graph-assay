from app import create_app


def boot(debug):
    app = create_app(debug)
    app.load_plugins(["auth"])
    return app


boot(True)
