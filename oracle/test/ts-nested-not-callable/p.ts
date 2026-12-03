// SPEC §5 `nested-callable` needs a function bound to the name. A function-typed parameter of an
// arrow, a destructured callback, and a `let` declared with a function type but no initializer bind
// nothing a subject could hold: no unit. A typed const that is bound to an arrow is one.
export const withRetry = (fn: () => number): number => {
  return fn();
};

export const onPick = ({ onSelect }: { onSelect: (id: number) => void }): void => {
  onSelect(1);
};

export function waiter(): void {
  let release: () => void;
  new Promise<void>((resolve) => { release = resolve; });
  release!();
}

export function typed(): number {
  const twice: (x: number) => number = (x) => x * 2;
  return twice(2);
}

// An object literal's method whose name ends in digits keeps them (`sha2560:` is `sha256`).
export const hash = {
  sha256: (s: string): string => s,
  count: (s: string): number => s.length,
};

export function useHash(): number {
  return hash.sha256('a').length + hash.count('b');
}

// Review round 2: a typed parameter followed by a defaulted function, an inner arrow on the parameter's
// line, a type literal's member, and a declarator list with a later arrow bind no parameter and no `let`.
export const wrap = (fn: () => void) => { const inner = () => fn(); inner(); };
export const g2 = (opts: { a: () => number }, cb = () => 1): number => opts.a() + cb();
export function lets(): number { let release: () => void, other = () => 1; release = other; release(); return other(); }
// Review round 3: a quoted or private name bound to a function, and a function bound with .bind(), are callable.
export function quoted(): number { const o = { 'q': () => 1 }; return o.q(); }
export class K {
  #p = () => 1;
  run(): number { return this.#p(); }
}
export function bound(): number { const h = function () { return 1; }.bind(null); return h(); }
