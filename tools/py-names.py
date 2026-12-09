"""Report names a Python file reads as module globals but never binds (#221).

usage: python tools/py-names.py <file>...
Prints `<file>:<line>: undefined name '<name>'` for each and exits 1 if there is any.

tools/shrink.ts --check runs this after py_compile, which checks syntax only: a reducer that
deletes an import the remaining code still reads would otherwise pass. Stdlib only, because it
runs on the sandbox image's interpreter. A file with `from X import *` is skipped: any name may
come from it. Names bound only at run time (globals()[...] = ..., exec) are not seen, and neither
are names in annotations that are never evaluated: strings, and every annotation in a file with
`from __future__ import annotations`.
"""
import ast
import builtins
import importlib.util
import symtable
import sys

BINDS = ('is_assigned', 'is_imported', 'is_namespace')


def binds(symbol):
    return any(getattr(symbol, f)() for f in BINDS)


def scopes(table):
    yield table
    for child in table.get_children():
        yield from scopes(child)


def ignored(name):
    # compiler internals (.0, .type_params) and dunders: module and class scopes define some
    # implicitly, and which ones differs by version (__module__, __qualname__, 3.14's __annotate__)
    return name.startswith('.') or (len(name) > 4 and name.startswith('__') and name.endswith('__'))


def module_walrus(tree):
    """Walrus targets outside any def, lambda or class: one in a module-level comprehension binds
    the module name, which symtable records only as declared global, as `global x` in a function does."""
    out = set()
    def visit(node, nested):
        nested = nested or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef))
        if not nested and isinstance(node, ast.NamedExpr) and isinstance(node.target, ast.Name):
            out.add(node.target.id)
        for child in ast.iter_child_nodes(node):
            visit(child, nested)
    visit(tree, False)
    return out


def undefined(source, filename):
    """Sorted (line, name) pairs for globals read but never bound, or None when a star import makes that unknowable."""
    tree = ast.parse(source, filename)
    if any(isinstance(n, ast.ImportFrom) and any(a.name == '*' for a in n.names) for n in ast.walk(tree)):
        return None
    top = symtable.symtable(source, filename, 'exec')
    tables = list(scopes(top))
    bound = {s.get_name() for s in top.get_symbols() if binds(s)} | module_walrus(tree)
    # `global x` and an assignment in a nested scope bind x in the module too.
    bound |= {s.get_name() for t in tables[1:] for s in t.get_symbols() if s.is_global() and binds(s)}
    read = {s.get_name() for t in tables for s in t.get_symbols()
            if s.is_referenced() and (t is top or s.is_global())}
    names = {n for n in read - bound if n not in vars(builtins) and not ignored(n)}
    first = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            # a private name read in a class body is mangled: __x in class C is _C__x
            for n in [node.id] if node.id in names else [n for n in names if node.id.startswith('__') and n.endswith(node.id)]:
                first[n] = min(first.get(n, node.lineno), node.lineno)
    return sorted((first.get(n, 0), n) for n in names)


def main(files):
    problems = []
    for f in files:
        try:
            with open(f, 'rb') as fh:
                source = importlib.util.decode_source(fh.read())
            found = undefined(source, f)
        except (SyntaxError, ValueError) as e:
            problems.append(f'{f}:{getattr(e, "lineno", None) or 0}: cannot check: {e}')
            continue
        problems += [f'{f}:{line}: undefined name {name!r}' for line, name in found or []]
    print('\n'.join(problems)) if problems else None
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
