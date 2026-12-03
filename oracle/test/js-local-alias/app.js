// SPEC §5 `local-module-alias`: a local bound from a dynamic import or require. A local function
// whose body calls require() is not one, so a subject that links its call to the top-level
// function of the same name has linked a name the code shadows: local-shadow.
function load(name) {
  return name;
}

function main() {
  function load(name) {
    return require(name);
  }
  const fs = require('fs');
  load('x');
  return fs;
}

module.exports = { main, load };
