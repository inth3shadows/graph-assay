export function handler(): number {
  return 1;
}

export function tag(s: TemplateStringsArray): string {
  return s.join('');
}

export class Foo {}

export class Box {
  get size(): number {
    return 1;
  }
}

export function run(b: Box): unknown {
  const cbs = [handler];
  const opts = { fetch: handler };
  const x = new Foo;
  const t = tag`hi`;
  const r = handler.call(null);
  const n = b.size;
  const s = `${handler()}`;
  return [cbs, opts, x, t, r, n, s];
}

export class Other {
  handler(): number {
    return 2;
  }
}

export function ident<T>(x: T): T {
  return x;
}

export function more(o: Other): unknown {
  const a = handler /* retry */ ();
  const b = handler
    // why
    ();
  const c = new (Foo);
  const d = [o.handler(), handler];
  const e = ident
    <number>(1);
  const f = handler /* a
    more */ (1);
  const g = handler
    /*
     why
    */
    (1);
  return [a, b, c, d, e, f, g];
}
