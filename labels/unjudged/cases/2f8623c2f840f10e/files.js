function byName(a, b) {
  return a.path.localeCompare(b.path);
}
module.exports = { byName };
