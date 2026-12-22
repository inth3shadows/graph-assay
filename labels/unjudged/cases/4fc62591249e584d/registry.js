class Registry {
  constructor() {
    this.names = new Set();
  }
  use(name) {
    this.names.add(name);
  }
}
module.exports = { Registry };
