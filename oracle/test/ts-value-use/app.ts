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
