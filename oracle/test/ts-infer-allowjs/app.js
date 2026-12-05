'use strict';
const { add, normalize } = require('./util');

function build() {
  const x = add('a', 'b');
  return normalize(x);
}

module.exports = { build };
