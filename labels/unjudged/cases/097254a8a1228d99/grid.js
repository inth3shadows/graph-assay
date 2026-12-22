class Grid {
  constructor(rows) {
    this.rows = rows;
  }
  map(fn) {
    return new Grid(this.rows.map((row) => row.map(fn)));
  }
}
module.exports = { Grid };
