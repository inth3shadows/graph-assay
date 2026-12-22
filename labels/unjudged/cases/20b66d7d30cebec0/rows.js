function readRows(text) {
  return text.split('\n').map((line) => line.split(','));
}
module.exports = { readRows };
