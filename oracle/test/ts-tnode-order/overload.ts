// Overloads: one definition with several signatures, each a node that holds one of its sites.
export function pick(x: string): string;
export function pick(x: number): number;
export function pick(x: any): any {
  return x;
}

// The implementation is given another kind (patched): a one-line signature's span is the inner one and wins.
export class P {
  get(x: string): string;
  get(x: number): number;
  get(x: any): any {
    return x;
  }
}

// One signature is given another kind (patched): of two one-line spans, the kind earlier in DEF_KINDS wins.
export class Q {
  put(x: string): string;
  put(x: number): number;
  put(x: any): any {
    return x;
  }
}
