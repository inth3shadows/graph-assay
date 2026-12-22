const entries = [];
function record(name, amount) {
  entries.push({ name, amount });
}
function total() {
  return entries.reduce((sum, e) => sum + e.amount, 0);
}
module.exports = { record, total };
