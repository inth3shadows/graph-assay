const { Database } = require('./database');
function report() {
  const db = new Database('stats');
  const n = db.count('visits');
  db.close();
  return n;
}
report();
