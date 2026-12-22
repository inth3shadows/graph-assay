const boxes = [];
function removeAll(before) {
  return boxes.filter((b) => b.year >= before);
}
module.exports = { removeAll, boxes };
