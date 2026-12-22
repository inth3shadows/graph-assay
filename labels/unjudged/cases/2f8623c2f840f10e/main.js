const { byName, sortRows } = require('./table');
function render(rows) {
  const sorted = sortRows(rows, byName);
  return sorted.map((r) => r.name).join(',');
}
render([{ name: 'pear' }, { name: 'fig' }]);
