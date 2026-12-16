"""Compile Python candidate files and report what pyright does not (tools/shrink.ts --check, #221).

usage: python -I tools/py-check.py [--input <input dir>] <candidate dir> <file>...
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
With --input (the fixture the candidate was reduced from), also one line per binding the reduction
deleted that the candidate still references (deleted_bindings): the reducer only deletes, so a name
whose binding went away but is still read, imported or named is broken whatever pyright can see
(an unreachable `else:`, an ignore comment, a stub beside the module, a `__getattr__`).
tools/shrink.ts rejects a candidate only for problems its input did not have, so a pattern that is
valid in the input (a module that calls its own init function) does not block a reduction.
Exit 125 on an internal error or a Python before 3.12 (the version pyright checks), which tools/shrink.ts reports as an
execution error.
"""
import ast
import os
import sys
from collections import Counter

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


class Scan(ast.NodeVisitor):
    """One file's bindings and references. binds: Counter of (scope, name), where scope is the tuple
    of enclosing def/class names, () for the module and ('.attr',) for attribute stores; loads: (scope,
    name) reads; attrs/strings: attribute names read and identifier strings; imported: (module, name)
    of `from module import name`; stars: star imports; modrefs: module names imports mention.
    Each comprehension and lambda is its own scope (a frame, one per node, #230): its targets and
    parameters bind only there and are neither binds nor loads; a name it reads that no frame binds is a
    read of the def/class scope around it, past any class when a comprehension is on the way."""

    def __init__(self, rel=''):
        self.rel = rel
        self.scope, self.kinds, self.glob = (), {(): 'module'}, {}
        self.binds, self.stars = Counter(), Counter()
        self.loads, self.imported = [], []
        self.attrs, self.strings, self.modrefs, self.starred = set(), set(), set(), set()
        self.frames = []  # ('comp' | 'lambda', names it binds), innermost last

    def bind(self, name):
        self.binds[((), name) if name in self.glob.get(self.scope, ()) else (self.scope, name)] += 1

    def enter(self, node, kind):
        self.bind(node.name)
        for d in node.decorator_list:
            self.visit(d)
        outer = self.scope
        self.scope = outer + (node.name,)
        self.kinds[self.scope] = kind
        for c in ast.iter_child_nodes(node):
            if c not in node.decorator_list:
                self.visit(c)
        self.scope = outer

    def visit_FunctionDef(self, n):
        self.enter(n, 'function')

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, n):
        self.enter(n, 'class')

    def visit_Global(self, n):
        self.glob.setdefault(self.scope, set()).update(n.names)

    def visit_arg(self, n):
        self.bind(n.arg)
        self.generic_visit(n)

    def read_scope(self):
        """The scope a read here resolves in when no frame binds the name: a comprehension's body skips
        the class scopes around it, to the enclosing function or module."""
        sc = self.scope
        if any(kind == 'comp' for kind, _ in self.frames):
            while sc and self.kinds.get(sc) == 'class':
                sc = sc[:-1]
        return sc

    def visit_Name(self, n):
        if isinstance(n.ctx, ast.Load):
            if not any(n.id in names for _, names in self.frames):
                self.loads.append((self.read_scope(), n.id))
        else:
            self.bind(n.id)

    def visit_NamedExpr(self, n):
        """A walrus binds in the nearest enclosing lambda, else in the function or module around the
        comprehensions it is in (PEP 572), as an assignment there would."""
        self.visit(n.value)
        lam = next((names for kind, names in reversed(self.frames) if kind == 'lambda'), None)
        if lam is not None:
            lam.add(n.target.id)
        else:
            self.bind(n.target.id)

    def visit_Lambda(self, n):
        a = n.args
        for d in a.defaults + a.kw_defaults:  # evaluated in the scope around the lambda
            if d is not None:
                self.visit(d)
        params = {x.arg for x in a.posonlyargs + a.args + a.kwonlyargs + [a.vararg, a.kwarg] if x is not None}
        self.frames.append(('lambda', params | lambda_walrus(n)))
        self.visit(n.body)
        self.frames.pop()

    def visit_comprehension_node(self, n):
        gens = n.generators
        self.visit(gens[0].iter)  # evaluated in the scope around the comprehension
        self.frames.append(('comp', set().union(*(target_names(g.target) for g in gens))))
        for i, g in enumerate(gens):
            self.visit_target(g.target)
            if i:
                self.visit(g.iter)
            for c in g.ifs:
                self.visit(c)
        for e in (n.key, n.value) if isinstance(n, ast.DictComp) else (n.elt,):
            self.visit(e)
        self.frames.pop()

    visit_ListComp = visit_SetComp = visit_DictComp = visit_GeneratorExp = visit_comprehension_node

    def visit_target(self, t):
        """A comprehension target: its names are the frame's; an attribute or subscript binds no name,
        but what it is taken from is read."""
        if isinstance(t, (ast.Tuple, ast.List)):
            for e in t.elts:
                self.visit_target(e)
        elif isinstance(t, ast.Starred):
            self.visit_target(t.value)
        elif isinstance(t, ast.Attribute):
            self.visit(t.value)
        elif isinstance(t, ast.Subscript):
            self.visit(t.value)
            self.visit(t.slice)

    def visit_Attribute(self, n):
        if isinstance(n.ctx, ast.Store):
            self.binds[(('.attr',), n.attr)] += 1
        else:
            self.attrs.add(n.attr)
        self.generic_visit(n)

    def visit_Import(self, n):
        for a in n.names:
            self.bind(a.asname or a.name.split('.')[0])
            self.modrefs.update(a.name.split('.'))

    def source(self, n):
        """The module name `from ... import` reads from: the last part of its module, or for a bare
        relative import (`from . import x`) the package directory it names."""
        if n.module:
            return n.module.split('.')[-1]
        base = os.path.dirname(self.rel)
        for _ in range(n.level - 1):
            base = os.path.dirname(base)
        return os.path.basename(base)

    def visit_ImportFrom(self, n):
        mod = self.source(n)
        self.modrefs.update((n.module or '').split('.'))
        for a in n.names:
            if a.name == '*':
                self.stars[(n.module, n.level)] += 1
                self.starred.add(mod)
            else:
                self.bind(a.asname or a.name)
                self.imported.append((mod, a.name))
                self.modrefs.add(a.name)

    def visit_ExceptHandler(self, n):
        if n.name:
            self.bind(n.name)
        self.generic_visit(n)

    def visit_MatchAs(self, n):
        if n.name:
            self.bind(n.name)
        self.generic_visit(n)

    visit_MatchStar = visit_MatchAs

    def visit_Constant(self, n):
        if isinstance(n.value, str) and n.value.isidentifier():
            self.strings.add(n.value)


def target_names(t):
    """Names a comprehension target binds: Name, Tuple, List and Starred bind, Attribute and Subscript none."""
    if isinstance(t, ast.Name):
        return {t.id}
    if isinstance(t, (ast.Tuple, ast.List)):
        return set().union(*map(target_names, t.elts))
    if isinstance(t, ast.Starred):
        return target_names(t.value)
    return set()


def lambda_walrus(lam):
    """Names a walrus binds in the lambda's own scope: one in its body, also inside a comprehension there
    or in a nested lambda's defaults, but not in a nested lambda's body."""
    out, stack = set(), [lam.body]
    while stack:
        n = stack.pop()
        if isinstance(n, ast.NamedExpr):
            out.add(n.target.id)
        if isinstance(n, ast.Lambda):
            stack.extend(d for d in n.args.defaults + n.args.kw_defaults if d is not None)
            continue
        stack.extend(ast.iter_child_nodes(n))
    return out


SKIP_DIRS = {'__pycache__', 'node_modules', 'node_modules.fixture', '.git', '.codegraph'}


def scan_dir(d):
    """Scan of every .py file under d, by path relative to d, outside the directories the check and
    pyright leave out. A file that does not parse is left out too: compile() has already rejected one
    the check covers."""
    out = {}
    for top, dirs, names in os.walk(d):
        dirs[:] = [x for x in dirs if x not in SKIP_DIRS]
        for name in names:
            if name.endswith('.py'):
                path = os.path.join(top, name)
                rel = os.path.relpath(path, d)
                try:
                    with open(path, 'rb') as fh:
                        tree = ast.parse(fh.read(), filename=path)
                    scan = Scan(rel)
                    scan.visit(tree)
                except (SyntaxError, ValueError, RecursionError, MemoryError):
                    continue
                out[rel] = scan
    return out


def module_name(rel):
    parts = rel[:-3].split(os.sep)
    return parts[-2] if parts[-1] == '__init__' and len(parts) > 1 else parts[-1]


def deleted_bindings(input_root, root):
    """A binding the input has and the candidate lost, where the candidate still references the name:
    a read in that scope or a nested one; for module and class names also an import of it, an
    attribute of that name or an identical string (for class names only when nothing else binds it);
    a module file still imported; and any deleted star import or special-name binding."""
    a, b = scan_dir(input_root), scan_dir(root)
    out = []
    exported = lambda s, sc: sc == ('.attr',) or s.kinds.get(sc) in ('module', 'class')
    still = {n for s in b.values() for (sc, n), c in s.binds.items() if c and exported(s, sc)}
    attrs = set().union(*(s.attrs | s.strings for s in b.values()))
    modrefs = set().union(*(s.modrefs for s in b.values()))
    live = {module_name(f) for f in b}
    for f, sa in sorted(a.items()):
        sb = b.get(f)
        if sb is None:
            if module_name(f) in modrefs and module_name(f) not in live:
                out.append(f'{f}: deleted module {module_name(f)!r} is still imported')
            sb = Scan()
        elif any(sb.stars[k] < c for k, c in sa.stars.items()):
            out.append(f'{f}: a star import was deleted')
        for (sc, n), c in sorted(sa.binds.items()):
            if sb.binds[(sc, n)] >= c:
                continue
            where = '.'.join(sc) or 'the module'
            if n.startswith('__') and n.endswith('__') and exported(sa, sc) and n not in ('__init__', '__repr__', '__str__'):
                out.append(f'{f}: a binding of {n!r} in {where} was deleted')
                continue
            if any(m == n and ls[:len(sc)] == sc for ls, m in sb.loads):
                out.append(f'{f}: {n!r} is still read but a binding of it in {where} was deleted')
            if not exported(sa, sc):
                continue
            if sc == () and any(mod == module_name(f) and nm == n for s in b.values() for mod, nm in s.imported):
                out.append(f'{f}: {n!r} is still imported from {module_name(f)!r} but a binding of it was deleted')
            elif sc == () and any(module_name(f) in s.starred and any(m == n for _, m in s.loads) for s in b.values()):
                out.append(f'{f}: {n!r} is still read through a star import of {module_name(f)!r} but a binding of it was deleted')
            elif n in attrs and (sc == () or n not in still):
                out.append(f'{f}: {n!r} is still referenced as an attribute or string but a binding of it in {where} was deleted')
    return sorted(set(out))


def main(argv):
    input_root = None
    if argv[:1] == ['--input']:
        input_root, argv = os.path.abspath(argv[1]), argv[2:]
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
    found = problems(root, kept, trees) + (deleted_bindings(input_root, root) if input_root else [])
    if found:
        print('\n'.join(found))
    return 0


if __name__ == '__main__':
    if sys.version_info < (3, 12):
        print('tools/py-check.py needs Python 3.12 or later')
        sys.exit(125)
    sys.setrecursionlimit(100_000)  # ast walks are iterative; this covers ast.parse on deep but valid source
    try:
        sys.exit(main(sys.argv[1:]))
    except Exception:
        import traceback
        traceback.print_exc()
        sys.exit(125)
