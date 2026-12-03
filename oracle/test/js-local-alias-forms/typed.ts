// A typed binding whose annotation holds an arrow is still the import; a generic arrow is a function.
export function outerTyped(): number {
  const helper: () => number = require('./lib.js').helper;
  return helper();
}
export function outerGeneric(): number {
  const helper = <T,>(n: T) => require('./lib.js').helper(n);
  return helper(1);
}
