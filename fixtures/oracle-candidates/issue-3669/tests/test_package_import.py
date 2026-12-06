# tests/test_package_import.py
import pkg


def test_function_through_package():
    pkg.echo("c")


def test_class_through_package():
    pkg.Path()
