const state = {};
function openValve(id) {
  state[id] = 'open';
  return state;
}
function closeValve(id) {
  state[id] = 'closed';
  return state;
}
module.exports = { openValve, closeValve };
