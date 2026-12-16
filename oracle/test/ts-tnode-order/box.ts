// The constructor's span runs on to `a`'s first line (patched), so both the constructor and node `a` hold the
// definition of the aliased call `b()`, and the constructor's span is the inner one. Node `a` is named like the
// definition and wins over a holder named like neither.
export class Box {
  n = 0;
  constructor() {
    this.n = 1;
  }
}
export function a(): number {
  let x = 1;
  x += 1;
  x += 1;
  x += 1;
  return x;
}
