const store = require('./store');
function reset() {
  store.put('a', 1);
  store.clear();
  return store.size();
}
reset();
