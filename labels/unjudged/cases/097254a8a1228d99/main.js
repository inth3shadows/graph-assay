const { Grid } = require('./grid');
function widths(names) {
  const sizes = names.map((n) => n.length);
  return Math.max(...sizes);
}
const grid = new Grid([[1, 2], [3, 4]]);
widths(['id', 'title']);
grid.map((v) => v + 1);
