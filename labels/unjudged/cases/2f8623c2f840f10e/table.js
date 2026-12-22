function byName(a, b) {
  return a.name < b.name ? -1 : 1;
}
function sortRows(rows, compare) {
  const out = [...rows];
  for (let i = 1; i < out.length; i++) {
    for (let j = i; j > 0 && compare(out[j], out[j - 1]) < 0; j--) {
      [out[j], out[j - 1]] = [out[j - 1], out[j]];
    }
  }
  return out;
}
module.exports = { byName, sortRows };
