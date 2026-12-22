const { Store } = require('./store');
class FileStore extends Store {
  pathOf(k) {
    return this.root + '/' + k;
  }
}
exports.FileStore = FileStore;
