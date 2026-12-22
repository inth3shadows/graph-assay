class Store {
  constructor(root) {
    this.root = root;
    this.items = new Map();
  }
  set(k, v) {
    this.items.set(k, v);
  }
}
exports.Store = Store;
