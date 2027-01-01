export function over(x: number): number;
export function over(x: string): string;
export function over(x: any): any {
  return x;
}

export class Box {
  constructor(readonly x: number) {}
}

export function useOver() {
  return over(1);
}

export function useBox() {
  return [new Box(1), new Box(2)];
}

// The test moves the nodes of these two to the first two declarations of `over`.
export function first() {}
export function second() {}
