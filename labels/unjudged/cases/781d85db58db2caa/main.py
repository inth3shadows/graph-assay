from cookies import CookieJar
from headers import Headers

jar = CookieJar()
headers = Headers()
jar["session"] = "abc"
headers["cookie"] = jar.header()
