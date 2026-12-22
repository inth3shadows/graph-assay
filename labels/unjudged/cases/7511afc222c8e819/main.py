from lazy import Lazy

lazy = Lazy("report")
title = lazy.name
print(title, lazy.pages)
