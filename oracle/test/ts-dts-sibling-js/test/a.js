'use strict';
const lib = require('../');
const { add, Calc } = require('../index');

function run() {
  const c = new Calc();
  c.sum(1, 2);
  lib.add(3, 4);
  lib.ghost();
  return add(1, 2);
}

module.exports = { run };
