import * as self from './main';
export * as next from './main';
export const items = [1];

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

export class Foo {}

export function bareNew() {
  return [new Foo, new Foo()];
}

export function typed() {
  const a: Foo = new Foo; return a;
}

export function again(x: number): typeof self {
  return self;
}

export function chained() {
  return again(1).again(2);
}

export function spread() {
  return [...again(1).again(2).items];
}

export function throughMember() {
  return again(1).next.again(2);
}

export function pastComment() {
  return again(1)./* c */again(2);
}

// The test moves the nodes of these two to the first two declarations of `over`.
export function first() {}
export function second() {}
