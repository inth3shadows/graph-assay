export interface User { id: number }
export interface Foo { id: number }
export function isUser<T>(x: unknown): x is T { return true; }
export function make<T>(n: number): T { return {} as T; }
export function count<T>(n: number): number { return n; }
export function run<T>(): void {}
