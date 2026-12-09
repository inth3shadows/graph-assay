"""Check that Python candidate files compile and read only names they bind (tools/shrink.ts --check, #221).

usage: python -I tools/py-names.py <candidate dir> <file>...
Prints one `<file>:<line>: <problem>` line per problem and exits 1 if there is any. Exits 125 when it
cannot run (Python before 3.11, an internal error), which tools/shrink.ts reports as an execution
error rather than as a rejected candidate.

1. compile(): the call py_compile makes, so syntax and compiler errors reject as before. It runs here
   rather than as `python -m py_compile`, which searched the candidate dir first on Pythons before 3.11:
   a candidate's own py_compile.py replaced the stdlib module.
2. pyflakes 4.1.0 (vendored in tools/vendor/, unmodified): its undefined-name and undefined-local
   reports. It follows statement order in module and class scope, class-scope annotations and
   `except NameError` guards. The builtins of every Python version count as defined, so
   version-guarded code passes. pyflakes counts `global x` in a function as a module binding, so a
   declared global that nothing ever binds is checked here.
3. `from X import n` and `import X.n`, where X is a module of the candidate (relative, or under the
   candidate dir or its src/): X must bind n or have a submodule n. A star import or a module
   __getattr__ in X allows any n; a stdlib module name is never looked up in the candidate; an import
   guarded by `except ImportError` (or a broader handler) is not checked.

Not seen: names bound only at run time (globals().update, exec), which are reported as undefined.
"""
import ast
import os
import sys

OTHER_BUILTINS = {  # builtins of other Python versions: Python 2, and those added after 3.11
    'apply', 'basestring', 'buffer', 'cmp', 'coerce', 'execfile', 'file', 'intern', 'long', 'raw_input',
    'reduce', 'reload', 'unichr', 'unicode', 'xrange', 'StandardError',
    'PythonFinalizationError', '_IncompleteInputError',
}
IMPORT_ERRORS = {'ImportError', 'ModuleNotFoundError', 'Exception', 'BaseException'}
STDLIB = getattr(sys, 'stdlib_module_names', frozenset())
OWNERS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)


def module_scope(w):
    return next(s for s in w.deadScopes if isinstance(s, checker.ModuleScope))


def global_only(tree, w):
    """(line, name) for names a function or class declares `global` and some code reads, when nothing binds them."""
    scope = module_scope(w)
    declared, assigned, reads = set(), set(), {}
    stack = [(tree, None)]
    while stack:
        node, owner = stack.pop()
        inner = node if isinstance(node, OWNERS) else owner
        if isinstance(node, OWNERS) and not isinstance(node, ast.Lambda):
            assigned.add((owner, node.name))
        if isinstance(node, ast.Global) and owner is not None:
            declared.update((owner, n) for n in node.names)
        elif isinstance(node, ast.Name):
            if isinstance(node.ctx, ast.Store):
                assigned.add((owner, node.id))
            elif isinstance(node.ctx, ast.Load):
                reads.setdefault(node.id, node.lineno)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            assigned.update((owner, a.asname or a.name.split('.')[0]) for a in node.names)
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            reads.setdefault(node.target.id, node.lineno)  # `n += 1` reads n first: not a binding
            stack.append((node.value, owner))
            continue
        stack.extend((child, inner) for child in ast.iter_child_nodes(node))
    out = set()
    for owner, name in declared:
        b = scope.get(name)
        if b is not None and not isinstance(getattr(b, 'source', None), ast.Global):
            continue  # bound at module level
        if name in reads and not any((o, name) in assigned for o, n in declared if n == name):
            out.add((reads[name], name))
    return sorted(out)


def module_names(w):
    """The names a module binds at module level, or None when it can bind any name."""
    scope = module_scope(w)
    return None if scope.importStarred or '__getattr__' in scope else set(scope)


def guarded(tree):
    """Nodes inside a try body whose handlers catch ImportError (or a broader exception)."""
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Try, getattr(ast, 'TryStar', ast.Try))):
            for h in node.handlers:
                types = h.type.elts if isinstance(h.type, ast.Tuple) else [h.type]
                if any(t is None or (isinstance(t, ast.Name) and t.id in IMPORT_ERRORS)
                       or (isinstance(t, ast.Attribute) and t.attr in IMPORT_ERRORS) for t in types):
                    out.update(id(n) for stmt in node.body for n in ast.walk(stmt))
                    break
    return out


def imports(tree, filename):
    """(line, module parts, imported name, package dir of a relative import or None, display) per import."""
    skip = guarded(tree)
    for node in ast.walk(tree):
        if id(node) in skip:
            continue
        if isinstance(node, ast.Import):
            for a in node.names:
                parts = a.name.split('.')
                if len(parts) > 1:
                    yield node.lineno, parts[:-1], parts[-1], None, '.'.join(parts[:-1])
        elif isinstance(node, ast.ImportFrom):
            parts = node.module.split('.') if node.module else []
            base = None
            if node.level:
                base = os.path.dirname(os.path.abspath(filename))
                for _ in range(node.level - 1):
                    base = os.path.dirname(base)
            for a in node.names:
                yield node.lineno, parts, a.name, base, '.' * node.level + '.'.join(parts)


def resolutions(bases, parts):
    """(module file or None, package dir or None) for each base where a dotted path names something,
    in the import system's order: a package with __init__.py, a module file, a namespace dir."""
    out = []
    for base in bases:
        path = os.path.join(base, *parts)
        init = os.path.join(path, '__init__.py')
        if os.path.isfile(init):
            out.append((init, path))
        elif os.path.isfile(path + '.py'):
            out.append((path + '.py', None))
        elif os.path.isdir(path):
            out.append((None, path))
    return out


def main(argv):
    root, files = os.path.abspath(argv[0]), argv[1:]
    problems, names, trees = [], {}, {}
    for f in files:
        with open(f, 'rb') as fh:
            data = fh.read()
        try:
            compile(data, f, 'exec', dont_inherit=True)
        except (SyntaxError, ValueError) as e:
            problems.append(f'{f}:{getattr(e, "lineno", None) or 0}: {type(e).__name__}: {e}')
            continue
        tree = ast.parse(data, filename=f)
        w = checker.Checker(tree, filename=f, builtins=OTHER_BUILTINS, withDoctest=False)
        problems += [f'{f}:{m.lineno}: {m.message % m.message_args}' for m in sorted(w.messages, key=lambda m: m.lineno)
                     if isinstance(m, (messages.UndefinedName, messages.UndefinedLocal))]
        problems += [f'{f}:{line}: undefined name {name!r} (declared global, never bound)' for line, name in global_only(tree, w)]
        names[os.path.abspath(f)] = module_names(w)
        trees[f] = tree

    def names_of(path):
        if path not in names:  # a candidate module that is not among the files checked
            try:
                with open(path, 'rb') as fh:
                    names[path] = module_names(checker.Checker(ast.parse(fh.read(), filename=path), filename=path, withDoctest=False))
            except (OSError, SyntaxError, ValueError):
                names[path] = None
        return names[path]

    def provides(mod, pkg, name):
        if pkg and (os.path.isfile(os.path.join(pkg, name + '.py')) or os.path.isdir(os.path.join(pkg, name))):
            return True  # a submodule
        bound = names_of(os.path.abspath(mod)) if mod else set()
        return bound is None or name in bound

    for f, tree in trees.items():
        for line, parts, name, rel, shown in imports(tree, f):
            if name == '*' or (rel is None and parts[0] in STDLIB):
                continue
            found = resolutions([rel] if rel else [root, os.path.join(root, 'src')], parts)
            if found and not any(provides(mod, pkg, name) for mod, pkg in found):
                problems.append(f'{f}:{line}: cannot import {name!r} from {shown!r}: the candidate does not define it')
    if problems:
        print('\n'.join(problems))
    return 1 if problems else 0


if __name__ == '__main__':
    if sys.version_info < (3, 11):
        print(f'tools/py-names.py needs Python 3.11 or later (vendored pyflakes 4.1.0); this is {sys.version.split()[0]}')
        sys.exit(125)
    # pyflakes recurses once per AST level, and a 1500-term `a + b + ...` is valid Python. Calls between
    # Python functions use no C stack from 3.11 on, so a high limit costs only memory.
    sys.setrecursionlimit(100_000)
    try:
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'vendor'))
        for k in [k for k in os.environ if k.startswith('PYFLAKES_')]:
            del os.environ[k]  # pyflakes reads extra builtins and doctest mode from the environment
        from pyflakes import checker, messages
        sys.exit(main(sys.argv[1:]))
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(125)
