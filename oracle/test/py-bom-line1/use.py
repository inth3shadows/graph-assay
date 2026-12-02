from lib import run; run()
# SPEC §2 columns: scip-python counts the byte order mark above in line-1 columns. The import is repeated
# below the mark so a plain reader sees it.
from lib import run  # noqa: E402,F811
