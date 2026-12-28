import { skip } from './lib.ts';
export function byParam(skip: () => string): string { return skip(); }
export function byLocal(): string {
  const skip = (): string => 'local skip';
  return skip();
}
export function byImport(): string { return skip(); }
console.log(byParam(() => 'argument'), byLocal(), byImport());
