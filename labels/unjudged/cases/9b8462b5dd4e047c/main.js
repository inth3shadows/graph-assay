const { FileStore } = require('./stores/file');
const { Store } = require('./stores/store');
function open(dir) {
  const store = new FileStore(dir);
  store.set('a', 1);
  return store instanceof Store;
}
open('/var/data');
