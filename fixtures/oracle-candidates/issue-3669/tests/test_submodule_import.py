# tests/test_submodule_import.py
import pkg.utils


def test_function_through_package():
    pkg.echo("a")


def test_class_through_package():
    pkg.Path()


def test_function_through_submodule():
    pkg.utils.echo("b")
