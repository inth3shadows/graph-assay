'use strict';
// SPEC §7 / #149: this case has no tsconfig.json or jsconfig.json and holds a .d.ts, so scip-typescript's own
// --infer-tsconfig writes `{}` and indexes no .js. The oracle gives it an allowJs project instead.
function normalize(p) {
  return String(p).trim();
}

function add(root, p) {
  return normalize(p) + root;
}

module.exports = { add, normalize };
