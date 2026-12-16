// What a TS/JS local's definition binds, read from the file's syntax tree (SPEC §1 `nested-callable`,
// §5 `local-module-alias-binding`). A regex over the definition's lines could not tell a binding `=` from a
// default parameter's, a type annotation's arrow from a value's, or code from a string or comment (review
// of SPEC v7.0, rounds 1 and 2). The parser is the `typescript` package scip-typescript runs on: the oracle
// tools install's copy, in the npm tree of this checkout's lock or of oracle/run.sh's run (lib/npm-tree.ts;
// tools/setup-oracle-tools.sh, the Docker image), else the repo's pinned dev copy, the same version.
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { config } from '../lib/config.ts';
import { lockTree, npmTree } from '../lib/npm-tree.ts';

export type Binding = 'callable' | 'module' | 'other';

/** The files whose locals this reads: TypeScript and JavaScript, in every module flavour. */
export const TS_JS = /\.(?:[cm]?[jt]s|[jt]sx)$/;

let lib: any;
function typescript(): any {
  if (lib) return lib;
  // a run's tree (ORACLE_NPM_TREE), checked here: a value that names no tree is an error, never a fallback
  const runTree = process.env.ORACLE_NPM_TREE ? npmTree() : null;
  for (const from of [() => path.join(config.tools, runTree ?? lockTree(), 'package.json'), () => import.meta.url]) {
    try { lib = createRequire(from())('typescript'); return lib; } catch { /* next */ }
  }
  throw new Error('oracle: the typescript package is missing: run tools/setup-oracle-tools.sh (or npm ci in the repo)');
}

/** `bindingAt(file, line, col)`: what the local whose name starts at 1-based `line`, UTF-16 `col` binds.
 * - callable: a function, class or method declaration of that name, or a variable, object literal property or
 *   class field (a quoted or private name too) initialised with an arrow, function or class expression
 *   (parentheses, `as`, `!`, `satisfies`, type assertions and `.bind(...)` peeled off). A type annotation
 *   binds nothing.
 * - module: a variable (destructured or not) whose initializer is not a function and holds a `require(...)`,
 *   `module.require(...)` or dynamic `import(...)` call outside any nested function.
 * - other: everything else, a parameter (typed or defaulted) and a declaration with no initializer among
 *   them, and a position that holds no name. */
export function tsBindings(fileText: (file: string) => string) {
  // The most recently used trees only: a tree holds about 20 to 30 times its text, and a repo's locals are
  // asked about a document at a time (review round 3, X5).
  const KEEP = 16;
  const trees = new Map<string, any>();
  const tree = (file: string) => {
    let sf = trees.get(file);
    if (sf) { trees.delete(file); trees.set(file, sf); return sf; }
    const ts = typescript();
    const ext = path.extname(file).toLowerCase();
    const kind = ext === '.tsx' ? ts.ScriptKind.TSX : ext === '.jsx' ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(ext) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    // scip-typescript reads a file without its byte order mark, so its columns on line 1 do too (X9)
    sf = ts.createSourceFile(file, fileText(file).replace(/^\uFEFF/, ''), ts.ScriptTarget.Latest, true, kind);
    trees.set(file, sf);
    if (trees.size > KEEP) trees.delete(trees.keys().next().value);
    return sf;
  };
  return (file: string, line: number, col: number): Binding => {
    if (!TS_JS.test(file)) return 'other';
    const ts = typescript();
    const sf = tree(file);
    // a position the source does not hold (a stale index, a file the checkout lacks) names nothing (X1)
    const starts = sf.getLineStarts();
    if (!(line >= 1 && line <= starts.length && col >= 0)) return 'other';
    const pos = starts[line - 1] + col;
    // a column past the line's end (its newline included) is not on this line (Y2)
    if (line < starts.length ? pos >= starts[line] : pos > sf.text.length) return 'other';
    // the name at the definition: an identifier, a private name (`#p`), or a quoted or numeric property name,
    // whose position SCIP may give at its quote or just inside it (X2)
    const NAME = (n: any) => ts.isIdentifier(n) || ts.isPrivateIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
    let id: any = null;
    const visit = (n: any) => {
      if (id || pos < n.pos || pos >= n.end) return;
      if (NAME(n) && (n.getStart(sf) === pos || (!ts.isIdentifier(n) && !ts.isPrivateIdentifier(n) && n.getStart(sf) + 1 === pos))) { id = n; return; }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    if (!id) return 'other';
    // parentheses, `as`, `!`, `satisfies` and type assertions, and `.bind(...)` on a function (X4)
    const peel = (e: any): any => {
      for (;;) {
        if (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e))) e = e.expression;
        else if (e && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'bind' && isFunction(peel(e.expression.expression))) e = e.expression.expression;
        else return e;
      }
    };
    const isFunction = (e: any): boolean => !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isClassExpression(e));
    const p = id.parent;
    if ((ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassExpression(p)) && p.name === id) return 'callable';
    if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name === id) return isFunction(peel(p.initializer)) ? 'callable' : 'other';
    let decl = p;
    while (decl && (ts.isBindingElement(decl) || ts.isObjectBindingPattern(decl) || ts.isArrayBindingPattern(decl))) decl = decl.parent;
    if (!decl || !ts.isVariableDeclaration(decl)) return 'other';
    const init = peel(decl.initializer);
    if (!init) return 'other';
    if (isFunction(init)) return ts.isVariableDeclaration(p) && p.name === id ? 'callable' : 'other';
    // `require(...)`, `module.require(...)` (X7) or a dynamic `import(...)`
    const loads = (e: any) => e.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(e) && e.text === 'require')
      || (ts.isPropertyAccessExpression(e) && e.name.text === 'require' && ts.isIdentifier(e.expression) && e.expression.text === 'module');
    let imports = false;
    const scan = (n: any) => {
      if (imports || ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && loads(n.expression)) { imports = true; return; }
      ts.forEachChild(n, scan);
    };
    scan(init);
    return imports ? 'module' : 'other';
  };
}
