const { readRows } = require('./rows');
const { saveRow, saved } = require('./table');
function importText(text) {
  for (const row of readRows(text)) {
    saveRow(row);
  }
  return saved.length;
}
importText('a,1\nb,2');
