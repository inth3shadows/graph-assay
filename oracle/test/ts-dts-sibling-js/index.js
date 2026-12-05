'use strict';
// SPEC §4 (v8.0) `dts-sibling-impl`: index.d.ts declares what this file implements, and a require of the
// package resolves to the declaration, so the implementation here stands for it.
function add(a, b) {
  return a + b;
}

class Calc {
  sum(a, b) {
    return add(a, b);
  }
}

module.exports = { add, Calc };
