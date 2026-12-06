# scripts/tests/test_from_import.py
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from report import Row, load


def test_from_import():
    load("b")
    Row()
