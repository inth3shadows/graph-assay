"""Compile Python candidate files and report what pyright does not (tools/shrink.ts --check, #221).

usage: python -I tools/py-check.py <candidate dir> <file>...
Exit 1 with `<file>:<line>: <error>` lines when a file does not compile: compile(), the call py_compile
makes. It runs here, by path with -I, rather than as `python -m py_compile`: -m puts the current
directory first on sys.path, where a candidate's own py_compile.py replaced the stdlib module.

Otherwise exit 0, printing one `<file>:<line>: <problem>` line for each problem of two kinds that
pyright (the rest of the check) accepts although the import fails at run time:
- a name bound only inside functions, through `global`, that module-level code reads or another
  module imports: at import time nothing has bound it yet;
- `from . import x` in a package's __init__.py (or the same import by the package's absolute name)
  when x is neither a submodule (a .py, .pyi or native module, or a directory) nor bound otherwise:
  pyright takes the import itself as binding x.
tools/shrink.ts rejects a candidate only for problems its input did not have, so a pattern that is
valid in the input (a module that calls its own init function) does not block a reduction.
Exit 125 on an internal error or a Python before 3.10, which tools/shrink.ts reports as an
execution error.
"""
import ast
import os
import sys

COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)


def module_level(tree):
    """Nodes that run when the module is imported: everything outside function and lambda bodies.
    Decorators and defaults run at definition time; annotations are left out (they may be lazy)."""
    stack = list(tree.body)
    while stack:
        node = stack.pop()
        yield node
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            stack.extend(node.decorator_list)
            stack.extend(d for d in node.args.defaults + node.args.kw_defaults if d is not None)
        elif isinstance(node, ast.Lambda):
            stack.extend(d for d in node.args.defaults + node.args.kw_defaults if d is not None)
        elif isinstance(node, ast.AnnAssign):
            stack.extend(c for c in (node.target, node.value) if c is not None)
        else:
            stack.extend(ast.iter_child_nodes(node))


def bound_names(nodes):
    """Names the given nodes bind in the scope they run in."""
    out = set()
    for n in nodes:
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
            out.add(n.id)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(n.name)
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            out.update(a.asname or a.name.split('.')[0] for a in n.names)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            out.add(n.name)
        elif isinstance(n, (ast.MatchAs, ast.MatchStar)) and n.name:
            out.add(n.name)
        elif isinstance(n, ast.MatchMapping) and n.rest:
            out.add(n.rest)
    return out


def module_bindings(tree, skip=None):
    """Names the module scope binds (not class attributes, not comprehension targets), leaving out `skip`."""
    out, stack = set(), list(tree.body)
    while stack:
        n = stack.pop()
        if n is skip:
            continue
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(n.name)  # the body is another scope
            stack.extend(n.decorator_list)
            continue
        if isinstance(n, ast.Lambda):
            continue
        if isinstance(n, COMPREHENSIONS):  # only a walrus inside binds in the module
            out |= {w.target.id for w in ast.walk(n) if isinstance(w, ast.NamedExpr) and isinstance(w.target, ast.Name)}
            continue
        out |= bound_names([n])
        stack.extend(ast.iter_child_nodes(n))
    return out


def module_names(tree):
    """(names bound at module level, names bound only inside functions through `global`, open):
    open is True when the module can bind any name (a star import, or a module __getattr__)."""
    bound = module_bindings(tree)
    is_open = '__getattr__' in bound or any(
        isinstance(n, ast.ImportFrom) and any(a.name == '*' for a in n.names) for n in ast.walk(tree))
    global_only = set()
    for fn in ast.walk(tree):
        if isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
            declared = {name for n in ast.walk(fn) if isinstance(n, ast.Global) for name in n.names}
            if declared:
                global_only |= (declared & bound_names(ast.walk(fn))) - bound
    return bound, global_only, is_open


def has_submodule(package_dir, name):
    """Whether a package directory holds module `name`: a source, stub or native module, or a directory."""
    if os.path.isdir(os.path.join(package_dir, name)):
        return True
    return any(e.split('.')[0] == name and e.endswith(('.py', '.pyi', '.so', '.pyd'))
               for e in os.listdir(package_dir))


def resolve(bases, parts):
    """The module file a dotted path names under one of the bases, or None."""
    for base in bases:
        path = os.path.join(base, *parts)
        if os.path.isfile(os.path.join(path, '__init__.py')):
            return os.path.join(path, '__init__.py')
        if os.path.isfile(path + '.py'):
            return path + '.py'
    return None


def problems(root, files, trees):
    out = []
    cache = {}

    def names_of(path):
        path = os.path.abspath(path)
        if path not in cache:
            try:
                with open(path, 'rb') as fh:
                    cache[path] = module_names(ast.parse(fh.read(), filename=path))
            except (OSError, SyntaxError, ValueError, RecursionError, MemoryError):
                cache[path] = (set(), set(), True)
        return cache[path]

    for f, tree in zip(files, trees):
        here = os.path.dirname(os.path.abspath(f))
        _bound, global_only, _open = names_of(f)
        reads = {}
        for n in module_level(tree):
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and n.id in global_only:
                reads.setdefault(n.id, n.lineno)
        out += [f'{f}:{line}: {name!r} is bound only inside a function (global) but read at import'
                for name, line in sorted(reads.items(), key=lambda r: r[1])]
        for n in ast.walk(tree):
            if not isinstance(n, ast.ImportFrom):
                continue
            if n.level:
                base = here
                for _ in range(n.level - 1):
                    base = os.path.dirname(base)
                target = resolve([base], n.module.split('.') if n.module else [])
            else:
                target = resolve([root, os.path.join(root, 'src')], n.module.split('.')) if n.module else None
            if target is None or os.path.commonpath([root, os.path.abspath(target)]) != root:
                continue  # not a module of the candidate, or missing: pyright reports a missing one
            self_import = os.path.abspath(target) == os.path.abspath(f) and os.path.basename(f) == '__init__.py'
            t_bound, t_global_only, t_open = names_of(target)
            for a in n.names:
                if a.name == '*':
                    continue
                if os.path.basename(target) == '__init__.py' and has_submodule(os.path.dirname(target), a.name):
                    continue
                if self_import and a.name not in module_bindings(tree, skip=n):
                    out.append(f'{f}:{n.lineno}: cannot import {a.name!r} from its own package: no submodule {a.name!r}')
                elif not t_open and a.name in t_global_only:
                    out.append(f'{f}:{n.lineno}: cannot import {a.name!r}: {os.path.relpath(target, root)} binds it only inside a function (global)')
    return out


def main(argv):
    root, files = os.path.abspath(argv[0]), argv[1:]
    errors, trees, kept = [], [], []
    for f in files:
        with open(f, 'rb') as fh:
            data = fh.read()
        try:
            compile(data, f, 'exec', dont_inherit=True)
        except Exception as e:  # py_compile reports any exception as a failure, not only SyntaxError
            errors.append(f'{f}:{getattr(e, "lineno", None) or 0}: {type(e).__name__}: {e}')
            continue
        try:
            trees.append(ast.parse(data, filename=f)); kept.append(f)
        except (RecursionError, MemoryError) as e:
            errors.append(f'{f}:0: {type(e).__name__}: too deeply nested to parse')
    if errors:
        print('\n'.join(errors))
        return 1
    found = problems(root, kept, trees)
    if found:
        print('\n'.join(found))
    return 0


if __name__ == '__main__':
    if sys.version_info < (3, 10):
        print('tools/py-check.py needs Python 3.10 or later')
        sys.exit(125)
    sys.setrecursionlimit(100_000)  # ast walks are iterative; this covers ast.parse on deep but valid source
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(125)
