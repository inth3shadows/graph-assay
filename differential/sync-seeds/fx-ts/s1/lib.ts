function foo(): number { return 1; }
function bar(): number { return 2; }
export function run(): number { return bar(); }
export const __testing = {
  foo,
  bar,
};
