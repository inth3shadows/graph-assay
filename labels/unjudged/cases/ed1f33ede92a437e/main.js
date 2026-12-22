const inspect = require('node:util').inspect;
function dump(value) {
  return inspect(value, { depth: 1 });
}
dump({ a: { b: { c: 1 } } });
