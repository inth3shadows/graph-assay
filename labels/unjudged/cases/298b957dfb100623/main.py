from settings import Settings

settings = Settings({"debug": True, "port": 80})


def port():
    return settings.port


port()
