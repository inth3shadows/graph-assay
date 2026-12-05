'use strict';
const { Calc } = require('../index');

function run() {
  const c = new Calc(1);
  return c.sum(1, 2);
}

module.exports = { run };
