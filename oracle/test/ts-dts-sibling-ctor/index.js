'use strict';
// SPEC §4 `dts-sibling-impl`: index.d.ts declares a constructor this class does not define, so `new Calc(1)`
// resolves to the declaration's constructor; the class here is the callee.
class Calc {
  sum(a, b) {
    return a + b;
  }
}

module.exports = { Calc };
