const state = { version: 0 };
function refresh(version) {
  state.version = version;
}
module.exports = { refresh, state };
