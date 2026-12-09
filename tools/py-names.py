"""Check that Python candidate files compile and read only names they bind (tools/shrink.ts --check, #221).

usage: python -I tools/py-names.py [--known <module>,...] <candidate dir> <file>...
Prints one `<file>:<line>: <problem>` line per problem and exits 1 if there is any. Exits 125 when it
cannot run (Python before 3.11, an internal error), which tools/shrink.ts reports as an execution
error rather than as a rejected candidate. --known names the top-level modules of the input a candidate
was reduced from (tools/reduce.ts), so an import of one the reducer deleted is reported.

1. compile(): the call py_compile makes, so syntax and compiler errors reject as before. It runs here,
   by path, rather than as `python -m py_compile`: -m puts the current directory first on sys.path,
   where a candidate's own py_compile.py replaced the stdlib module.
2. Undefined names, from pyflakes 4.1.0 (vendored in tools/vendor/, unmodified). It follows statement
   order in module and class scope, class-scope annotations and `except NameError` guards. Changed here:
   `global x` no longer erases the reports of x already made (a module-level read before any function
   binds x fails at import), and `nonlocal x` no longer binds x in the module; a name read only through a
   star import must come from that module when its names are known; a class-body comprehension does not
   see class variables; Python 2 builtins count only under a `sys.version_info` test.
3. Imports of the candidate's own modules: the module must exist (a relative import, a dotted import
   under a candidate package, or a --known module) and bind the name or have it as a submodule. A
   `global` declaration does not bind a module name. An import guarded by `except ImportError` may
   fail when a handler binds the name instead, or when the name is never read.

Not seen: names bound only at run time (globals().update, exec), which are reported as undefined.
"""
import ast
import os
import sys

LATER_BUILTINS = {'PythonFinalizationError', '_IncompleteInputError'}  # builtins added after 3.12
PY2_BUILTINS = {'apply', 'basestring', 'buffer', 'cmp', 'coerce', 'execfile', 'file', 'intern', 'long',
                'raw_input', 'reduce', 'reload', 'unichr', 'unicode', 'xrange', 'StandardError'}
VERSION_TESTS = {'version_info', 'hexversion', 'PY2', 'PY3'}
IMPORT_ERRORS = {'ImportError', 'ModuleNotFoundError', 'Exception', 'BaseException'}
STDLIB = getattr(sys, 'stdlib_module_names', frozenset())
NO_IMPORT = {'antigravity', 'this', '__hello__', '__phello__'}  # stdlib modules that act when imported
COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
OWNERS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)


def load():
    """Import the vendored pyflakes; return its Checker with `global` and `nonlocal` handled as above."""
    global checker, messages
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'vendor'))
    for k in [k for k in os.environ if k.startswith('PYFLAKES_')]:
        del os.environ[k]  # pyflakes reads extra builtins and doctest mode from the environment
    sys.dont_write_bytecode = True  # -I ignores PYTHONPYCACHEPREFIX: write nothing into tools/vendor
    from pyflakes import checker, messages

    class Checker(checker.Checker):
        def GLOBAL(self, node):
            # pyflakes' GLOBAL without its first step, which deletes every UndefinedName already reported
            # for the name. Reports inside function bodies are dropped later when a function assigns it.
            module = self.scopeStack[0]
            if self.scope is not module:
                for name in node.names:
                    value = checker.Assignment(name, node)
                    module.setdefault(name, value)
                    value.used = (module, node)
                    for scope in self.scopeStack[1:]:
                        scope[name] = value
                    self.scope.indirect_assignments[name] = node

        def NONLOCAL(self, node):
            # pyflakes treats nonlocal as global and binds the name in the module. It names a variable of an
            # enclosing function, which compile() checks exists, so bind it in this scope only.
            for name in node.names:
                value = checker.Assignment(name, node)
                value.used = (self.scope, node)
                self.scope[name] = value

    return Checker


def module_scope(w):
    return next(s for s in w.deadScopes if isinstance(s, checker.ModuleScope))


def module_bound(w):
    """Names a module binds itself: not builtins, and not names only declared `global` in a function."""
    return {n for n, b in module_scope(w).items()
            if not isinstance(b, checker.Builtin) and not isinstance(getattr(b, 'source', None), ast.Global)}


def globals_info(tree):
    """(declared, assigned, reads): (owner, name) pairs declared `global`, (owner, name) bindings, and the
    first line each name is read on (a load, an augmented assignment or a del)."""
    declared, assigned, reads = set(), set(), {}
    stack = [(tree, None, False)]
    while stack:
        node, owner, in_comp = stack.pop()
        if isinstance(node, OWNERS):
            if not isinstance(node, ast.Lambda):
                assigned.add((owner, node.name))
            stack.extend((c, node, False) for c in ast.iter_child_nodes(node))
            continue
        if isinstance(node, ast.Global) and owner is not None:
            declared.update((owner, n) for n in node.names)
        elif isinstance(node, ast.Name):
            if not isinstance(node.ctx, ast.Store):
                reads[node.id] = min(reads.get(node.id, node.lineno), node.lineno)
            elif not in_comp:  # a comprehension's target is its own
                assigned.add((owner, node.id))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            assigned.update((owner, a.asname or a.name.split('.')[0]) for a in node.names)
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            reads[node.target.id] = min(reads.get(node.target.id, node.lineno), node.lineno)
            stack.append((node.value, owner, in_comp))
            continue
        elif isinstance(node, ast.NamedExpr):
            assigned.add((owner, node.target.id))  # binds in the enclosing function, even in a comprehension
            stack.append((node.value, owner, in_comp))
            continue
        stack.extend((c, owner, in_comp or isinstance(node, COMPREHENSIONS)) for c in ast.iter_child_nodes(node))
    return declared, assigned, reads


def body_names(tree):
    """(line, col) of every name inside a function or lambda body: code that runs when called, not when defined."""
    out, stack = set(), [(tree, False)]
    while stack:
        node, inside = stack.pop()
        if isinstance(node, ast.Name) and inside:
            out.add((node.lineno, node.col_offset))
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            for field, value in ast.iter_fields(node):
                for child in (value if isinstance(value, list) else [value]):
                    if isinstance(child, ast.AST):
                        stack.append((child, inside or field == 'body'))
        else:
            stack.extend((c, inside) for c in ast.iter_child_nodes(node))
    return out


def version_lines(tree):
    """Lines inside a branch of an `if` (or conditional expression) that tests the Python version."""
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.If, ast.IfExp)) and any(
                (isinstance(n, ast.Name) and n.id in VERSION_TESTS) or (isinstance(n, ast.Attribute) and n.attr in VERSION_TESTS)
                for n in ast.walk(node.test)):
            for part in (node.body, node.orelse):
                for stmt in (part if isinstance(part, list) else [part]):
                    out.update(range(stmt.lineno, stmt.end_lineno + 1))
    return out


def name_error_lines(tree):
    """Lines in a try body whose handlers catch NameError (or anything)."""
    out = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Try, getattr(ast, 'TryStar', ast.Try))) and any(
                h.type is None or any(isinstance(t, ast.Name) and t.id == 'NameError'
                                      for t in (h.type.elts if isinstance(h.type, ast.Tuple) else [h.type]))
                for h in node.handlers):
            for stmt in node.body:
                out.update(range(stmt.lineno, stmt.end_lineno + 1))
    return out


def stored(node):
    """Names a subtree binds."""
    out = set()
    for n in ast.walk(node):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
            out.add(n.id)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            out.add(n.name)
        elif isinstance(n, (ast.Import, ast.ImportFrom)):
            out.update(a.asname or a.name.split('.')[0] for a in n.names)
        elif isinstance(n, ast.arg):
            out.add(n.arg)
    return out


def class_comprehensions(tree, visible):
    """(line, name) for a name a class-body comprehension reads that only the class binds: the comprehension
    runs in its own scope, which does not see class variables (pyflakes lets it). Classes inside a function
    are skipped, since the comprehension also sees that function's names."""
    out = []

    def class_body(cls):
        bound, comps, stack = set(), [], list(cls.body)
        while stack:
            node = stack.pop()
            if isinstance(node, COMPREHENSIONS):
                comps.append(node)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                bound.add(node.name)
                if isinstance(node, ast.ClassDef):
                    class_body(node)
            elif not isinstance(node, ast.Lambda):
                if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                    bound.add(node.id)
                elif isinstance(node, (ast.Import, ast.ImportFrom)):
                    bound.update(a.asname or a.name.split('.')[0] for a in node.names)
                stack.extend(ast.iter_child_nodes(node))
        for comp in comps:
            first = {id(n) for n in ast.walk(comp.generators[0].iter)}  # evaluated in the class scope
            own = stored(comp)
            for n in ast.walk(comp):
                if (isinstance(n, ast.Name) and isinstance(n.ctx, ast.Load) and id(n) not in first
                        and n.id in bound and n.id not in own and n.id not in visible):
                    out.append((n.lineno, n.id))

    for node in tree.body if isinstance(tree, ast.Module) else []:
        stack = [node]
        while stack:
            n = stack.pop()
            if isinstance(n, ast.ClassDef):
                class_body(n)
            elif not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                stack.extend(c for c in ast.iter_child_nodes(n) if isinstance(c, ast.stmt))
    return out


def guards(tree):
    """id(node) -> the except handlers of the try whose body holds it, when one catches ImportError (or broader)."""
    out = {}
    for node in ast.walk(tree):
        if isinstance(node, (ast.Try, getattr(ast, 'TryStar', ast.Try))):
            for h in node.handlers:
                types = h.type.elts if isinstance(h.type, ast.Tuple) else [h.type]
                if any(t is None or (isinstance(t, ast.Name) and t.id in IMPORT_ERRORS)
                       or (isinstance(t, ast.Attribute) and t.attr in IMPORT_ERRORS) for t in types):
                    out.update((id(n), node.handlers) for stmt in node.body for n in ast.walk(stmt))
                    break
    return out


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


def literal_all(tree):
    """A module's `__all__` when it is a literal list or tuple of strings; None when it is set some other way;
    False when there is none."""
    found = False
    for node in tree.body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, (ast.AugAssign, ast.AnnAssign)) else []
        if any(isinstance(t, ast.Name) and t.id == '__all__' for t in targets):
            if found is not False or isinstance(node, ast.AugAssign) or not isinstance(node.value, (ast.List, ast.Tuple)):
                return None
            if not all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in node.value.elts):
                return None
            found = {e.value for e in node.value.elts}
    return found


class Candidate:
    def __init__(self, root, known, Checker):
        self.root, self.known, self.Checker = root, known, Checker
        self.cache = {}  # absolute path -> (tree, checker) or None
        self.exports = {}  # absolute path -> names(), None while being computed (an import cycle)

    def analyze(self, path, data=None):
        if path not in self.cache:
            self.cache[path] = None  # an import cycle sees "unknown"
            try:
                if data is None:
                    with open(path, 'rb') as fh:
                        data = fh.read()
                tree = ast.parse(data, filename=path)
                self.cache[path] = (tree, self.Checker(tree, filename=path, builtins=LATER_BUILTINS, withDoctest=False))
            except (OSError, SyntaxError, ValueError, RecursionError, MemoryError):
                pass
        return self.cache[path]

    def names(self, path):
        """Names `from <module> import n` finds in a candidate module, or None when it could be any name."""
        path = os.path.abspath(path)
        if path not in self.exports:
            self.exports[path] = None
            got = self.analyze(path)
            if got is not None:
                tree, w = got
                star = self.star_names(tree, path)
                if star is not None and '__getattr__' not in module_scope(w):
                    self.exports[path] = module_bound(w) | star
        return self.exports[path]

    def star_names(self, tree, filename):
        """Names this module's own star imports bring in, or None when one of them is unknowable."""
        out = submodules_bound(tree, filename)
        for node in ast.walk(tree):  # star imports are module level, but may sit in an if or a try
            if not (isinstance(node, ast.ImportFrom) and any(a.name == '*' for a in node.names)):
                continue
            parts = node.module.split('.') if node.module else []
            if node.level:
                base = relative_base(filename, node.level)
                found = resolutions([base], parts)
            elif parts[0] in STDLIB:
                got = stdlib_star(node.module)
                if got is None:
                    return None
                out |= got
                continue
            else:
                found = resolutions([self.root, os.path.join(self.root, 'src')], parts)
                if not found:
                    return None  # a third-party module (a deleted candidate module is reported as an import)
            for mod, _pkg in found[:1]:
                if mod is None:
                    continue  # a namespace package exports nothing to a star import
                got = self.analyze(os.path.abspath(mod))
                if got is None:
                    return None
                declared = literal_all(got[0])
                if declared is None:
                    return None
                names = self.names(mod)
                if names is None:
                    return None
                out |= declared if declared is not False else {n for n in names if not n.startswith('_')}
        return out

    def provides(self, mod, pkg, name):
        if pkg and (os.path.isfile(os.path.join(pkg, name + '.py')) or os.path.isdir(os.path.join(pkg, name))):
            return True  # a submodule
        bound = self.names(mod) if mod else set()
        return bound is None or name in bound

    def import_problem(self, parts, name, base, shown):
        """Why an import of a candidate module fails, or None when it works or the module is not the candidate's."""
        if base is not None:
            if os.path.commonpath([os.path.abspath(base), self.root]) != self.root:
                return None  # above the candidate: cannot be judged
            bases = [base]
        else:
            if parts[0] in STDLIB:
                return None
            bases = [self.root, os.path.join(self.root, 'src')]
            if not resolutions(bases, parts[:1]):
                return f'no module {parts[0]!r} in the candidate (the input had one)' if parts[0] in self.known else None
        found = resolutions(bases, [])
        for i in range(len(parts)):
            if found and all(pkg is None for _mod, pkg in found):
                return None  # below a plain module only sys.modules entries made at run time can be imported
            found = resolutions(bases, parts[:i + 1])
            if not found:
                return f'no module {shown!r} in the candidate'
        if name is not None and name != '*' and not any(self.provides(mod, pkg, name) for mod, pkg in found):
            return f'cannot import {name!r} from {shown!r}: the candidate does not define it'
        return None


def relative_base(filename, level):
    base = os.path.dirname(os.path.abspath(filename))
    for _ in range(level - 1):
        base = os.path.dirname(base)
    return base


def submodules_bound(tree, filename):
    """In a package's __init__.py, `from .sub import x` also binds `sub`: importing a submodule sets it as an
    attribute of the package, whose namespace is this module's."""
    if os.path.basename(filename) != '__init__.py':
        return set()
    return {n.module.split('.')[0] for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) and n.level == 1 and n.module}


def stdlib_star(module):
    """Names `from <stdlib module> import *` brings in on this Python, or None when unknown."""
    if module.split('.')[0] in NO_IMPORT:
        return None
    try:
        import importlib
        m = importlib.import_module(module)
    except Exception:
        return None
    names = getattr(m, '__all__', None)
    return set(names) if names is not None else {n for n in dir(m) if not n.startswith('_')}


def check_file(cand, f, data, problems):
    try:
        compile(data, f, 'exec', dont_inherit=True)
    except Exception as e:  # py_compile reports any exception as a failure, not only SyntaxError
        problems.append(f'{f}:{getattr(e, "lineno", None) or 0}: {type(e).__name__}: {e}')
        return
    try:
        got = cand.analyze(os.path.abspath(f), data)
        if got is None:
            raise MemoryError('pyflakes could not check it')
        tree, w = got
        declared, assigned, reads = globals_info(tree)
        star = cand.star_names(tree, f)
        guarded_lines, bodies = version_lines(tree), body_names(tree)
    except (RecursionError, MemoryError) as e:
        problems.append(f'{f}:0: too deeply nested to check ({type(e).__name__})')
        return
    global_assigned = {n for o, n in declared if (o, n) in assigned}
    implicit = submodules_bound(tree, f)
    name_guarded = name_error_lines(tree)
    for m in sorted(w.messages, key=lambda m: (m.lineno, m.col)):
        if isinstance(m, messages.UndefinedLocal):
            problems.append(f'{f}:{m.lineno}: {m.message % m.message_args}')
            continue
        # pyflakes reports a star-import usage before its own exemptions, which are repeated here.
        star_miss = (isinstance(m, messages.ImportStarUsage) and star is not None and m.message_args[0] not in star
                     and m.message_args[0] not in checker.DetectClassScopedMagic.names
                     and not (m.message_args[0] == '__path__' and os.path.basename(f) == '__init__.py')
                     and m.lineno not in name_guarded)
        if not (isinstance(m, messages.UndefinedName) or star_miss):
            continue
        name = m.message_args[0]
        if name in implicit:
            continue  # a submodule this package's __init__.py imported
        if name in PY2_BUILTINS and m.lineno in guarded_lines:
            continue  # a Python 2 branch
        if name in global_assigned and (m.lineno, m.col) in bodies:
            continue  # read when called, after some function assigned it
        problems.append(f'{f}:{m.lineno}: undefined name {name!r}')
    scope = module_scope(w)
    for o, n in sorted(declared, key=lambda d: d[1]):
        b = scope.get(n)
        if n in reads and n not in global_assigned and (b is None or isinstance(getattr(b, 'source', None), ast.Global)):
            problems.append(f'{f}:{reads[n]}: undefined name {n!r} (declared global, never bound)')
    visible = module_bound(w) | w.builtIns
    problems += [f'{f}:{line}: undefined name {n!r} (a class variable, which a comprehension cannot see)'
                 for line, n in class_comprehensions(tree, visible)]
    guard = guards(tree)
    loads = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Store)}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            items = [(a.name.split('.'), None, None, a.name, a.asname or a.name.split('.')[0]) for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            parts = node.module.split('.') if node.module else []
            base = relative_base(f, node.level) if node.level else None
            shown = '.' * node.level + '.'.join(parts)
            items = [(parts, a.name, base, shown, a.asname or a.name) for a in node.names]
        else:
            continue
        for parts, name, base, shown, bound in items:
            problem = cand.import_problem(parts, name, base, shown)
            if problem and id(node) in guard and (bound == '*' or bound not in loads
                                                  or any(bound in stored(h) for h in guard[id(node)])):
                continue  # the ImportError is caught, and the name is bound another way or never read
            if problem:
                problems.append(f'{f}:{node.lineno}: {problem}')


def main(argv):
    known = set()
    if argv[:1] == ['--known']:
        known, argv = {k for k in argv[1].split(',') if k}, argv[2:]
    cand = Candidate(os.path.abspath(argv[0]), known, load())
    problems = []
    for f in argv[1:]:
        with open(f, 'rb') as fh:
            check_file(cand, f, fh.read(), problems)
    problems = list(dict.fromkeys(problems))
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
        sys.exit(main(sys.argv[1:]))
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(125)
