const history = [];
function saveRow(row, user) {
  history.push({ row, user });
}
module.exports = { saveRow, history };
