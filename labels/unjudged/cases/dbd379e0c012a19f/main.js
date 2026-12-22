const { record } = require('./ledger');
function importAll(rows) {
  rows.forEach((row) => record(row.name, row.amount));
  return rows.length;
}
importAll([{ name: 'rent', amount: 900 }, { name: 'food', amount: 250 }]);
