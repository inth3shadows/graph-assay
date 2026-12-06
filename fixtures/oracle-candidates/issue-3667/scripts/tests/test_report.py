# scripts/tests/test_report.py
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import report as rp


def test_module_attribute():
    rp.load("a")
    rp.Row()
