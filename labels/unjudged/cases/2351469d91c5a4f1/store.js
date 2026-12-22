const cells = new Map();
function removeAll() {
  for (const k of [...cells.keys()]) cells.delete(k);
}
exports.put = (k, v) => cells.set(k, v);
exports.size = () => cells.size;
exports.clear = removeAll;
