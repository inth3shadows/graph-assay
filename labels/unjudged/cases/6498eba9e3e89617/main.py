from cookies import Jar

jar = Jar({"a": 1})
jar["b"] = 2
print(jar["b"])
