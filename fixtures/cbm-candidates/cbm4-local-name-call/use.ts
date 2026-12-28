import { skip } from './lib.ts';
export function byLocal(): string {
  const skip = (): string => 'local skip';
  return skip();
}
export function byImport(): string { return skip(); }
console.log(byLocal(), byImport());
