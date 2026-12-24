"""What Python itself says about signatures, for tools/py-signature-check.ts (SPEC section 2, `py-signature-scope`).

spans: file names on stdin, one JSON object on stdout. For each file, every `def` and `class` with its defaults or bases
       and keyword values, its annotations, and where its body starts, as Python's own parser gives them (1-based line,
       0-based UTF-16 column, as the oracle counts).
run <file> <callee,...>: executes a self-test program and prints who called each of the named functions:
       `<file> <line> <caller's qualified name> <callee>`.
"""
import ast
import json
import os
import sys
import warnings


def utf16(b):
    return len(b.decode('utf8', 'replace').encode('utf-16-le')) // 2


def definitions(raw):
    lines = raw.split(b'\n')
    bom = 3 if raw.startswith(b'\xef\xbb\xbf') else 0

    def pos(line, col):
        return [line, utf16(lines[line - 1][bom if line == 1 else 0:][:col])]

    def span(n):
        return [pos(n.lineno, n.col_offset), pos(n.end_lineno, n.end_col_offset)]

    out = []
    for n in ast.walk(ast.parse(raw)):
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            a = n.args
            around = [x for x in a.defaults + a.kw_defaults if x]
            args = [x for x in a.posonlyargs + a.args + a.kwonlyargs + [a.vararg, a.kwarg] if x]
            notes = [x.annotation for x in args if x.annotation] + ([n.returns] if n.returns else [])
        elif isinstance(n, ast.ClassDef):
            around, notes = n.bases + [k.value for k in n.keywords], []
        else:
            continue
        out.append({'kind': 'class' if isinstance(n, ast.ClassDef) else 'def', 'name': n.name, 'at': pos(n.lineno, n.col_offset),
                    'around': [span(x) for x in around], 'annotations': [span(x) for x in notes], 'body': span(n.body[0])[0]})
    return out


def spans():
    warnings.simplefilter('ignore')
    files, skipped = [], 0
    for f in filter(None, sys.stdin.read().split('\n')):
        try:
            with open(f, 'rb') as h:
                raw = h.read()
            raw.decode('utf8')
            if b'\r' in raw.replace(b'\r\n', b''):
                raise ValueError('a lone carriage return ends a line for Python, not for the oracle')
            files.append([f, definitions(raw)])
        except (OSError, ValueError, SyntaxError, RecursionError, MemoryError):
            skipped += 1
    json.dump({'python': sys.version.split()[0], 'skipped': skipped, 'files': files}, sys.stdout)


def run(file, callees):
    seen = set()

    def profile(frame, event, _arg):
        back = frame.f_back
        if event == 'call' and frame.f_code.co_filename == file and back and back.f_code.co_filename == file and frame.f_code.co_name in callees:
            seen.add((back.f_lineno, back.f_code.co_qualname, frame.f_code.co_name))
    with open(file, encoding='utf8') as h:
        code = compile(h.read(), file, 'exec')
    sys.setprofile(profile)
    try:
        exec(code, {'__name__': 'program'})
    finally:
        sys.setprofile(None)
    for line, caller, callee in sorted(seen):
        print(os.path.basename(file), line, caller, callee)


if len(sys.argv) == 2 and sys.argv[1] == 'spans':
    spans()
elif len(sys.argv) == 4 and sys.argv[1] == 'run':
    run(sys.argv[2], sys.argv[3].split(','))
else:
    sys.exit(__doc__)
