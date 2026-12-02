// What a TS/JS local's definition binds, read from the file's syntax tree (SPEC §1 `nested-callable`,
// §5 `local-module-alias-binding`). A regex over the definition's lines could not tell a binding `=` from a
// default parameter's, a type annotation's arrow from a value's, or code from a string or comment (review
// of SPEC v7.0, rounds 1 and 2). The parser is the `typescript` package scip-typescript runs on: the oracle
// tools install's copy (tools/setup-oracle-tools.sh, the Docker image), else the repo's pinned dev copy,
// the same version.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { config } from '../lib/config.ts';

export type Binding = 'callable' | 'module' | 'other';

/** The files whose locals this reads: TypeScript and JavaScript, in every module flavour. */
export const TS_JS = /\.(?:[cm]?[jt]s|[jt]sx)$/;

let lib: any;
function typescript(): any {
  if (lib) return lib;
  for (const from of [path.join(config.tools, 'package.json'), import.meta.url]) {
    try { lib = createRequire(from)('typescript'); return lib; } catch { /* next */ }
  }
  throw new Error('oracle: the typescript package is missing: run tools/setup-oracle-tools.sh (or npm ci in the repo)');
}

/** `bindingAt(file, line, col)`: what the local whose name starts at 1-based `line`, UTF-16 `col` binds.
 * - callable: a function, class or method declaration of that name, or a variable, object literal property or
 *   class field initialised with an arrow, function or class expression (parentheses, `as`, `!`, `satisfies`
 *   and type assertions peeled off). A type annotation binds nothing.
 * - module: a variable (destructured or not) whose initializer is not a function and holds a `require(...)`
 *   or dynamic `import(...)` call outside any nested function.
 * - other: everything else, a parameter (typed or defaulted) and a declaration with no initializer among
 *   them, and a position that holds no name. */
export function tsBindings(fileText: (file: string) => string) {
  const trees = new Map<string, any>();
  const tree = (file: string) => {
    let sf = trees.get(file);
    if (!sf) {
      const ts = typescript();
      const ext = path.extname(file).toLowerCase();
      const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      sf = ts.createSourceFile(file, fileText(file), ts.ScriptTarget.Latest, true, kind);
      trees.set(file, sf);
    }
    return sf;
  };
  return (file: string, line: number, col: number): Binding => {
    if (!TS_JS.test(file)) return 'other';
    const ts = typescript();
    const sf = tree(file);
    if (line < 1 || line > sf.getLineStarts().length) return 'other';
    const pos = sf.getPositionOfLineAndCharacter(line - 1, col);
    let id: any = null;
    const visit = (n: any) => {
      if (id || pos < n.pos || pos >= n.end) return;
      if (ts.isIdentifier(n) && n.getStart(sf) === pos) { id = n; return; }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    if (!id) return 'other';
    const peel = (e: any) => {
      while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
      return e;
    };
    const isFunction = (e: any) => !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e));
    const p = id.parent;
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p)) && p.name === id) return 'callable';
    if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name === id) return isFunction(peel(p.initializer)) ? 'callable' : 'other';
    let decl = p;
    while (decl && (ts.isBindingElement(decl) || ts.isObjectBindingPattern(decl) || ts.isArrayBindingPattern(decl))) decl = decl.parent;
    if (!decl || !ts.isVariableDeclaration(decl)) return 'other';
    const init = peel(decl.initializer);
    if (!init) return 'other';
    if (isFunction(init)) return ts.isVariableDeclaration(p) && p.name === id ? 'callable' : 'other';
    let imports = false;
    const scan = (n: any) => {
      if (imports || ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === 'require'))) { imports = true; return; }
      ts.forEachChild(n, scan);
    };
    scan(init);
    return imports ? 'module' : 'other';
  };
}
