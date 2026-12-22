class Database {
  constructor(name) {
    this.name = name;
    this.rows = { visits: [1, 2] };
  }
  count(table) {
    return this.rows[table].length;
  }
  close() {
    this.rows = null;
  }
}
module.exports = { Database };
