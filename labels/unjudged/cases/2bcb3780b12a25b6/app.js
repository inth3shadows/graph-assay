function createApp() {
  const routes = {};
  return {
    post(path, fn) {
      routes[path] = fn;
    },
    dispatch(path, req) {
      let status = 0;
      routes[path](req, (code) => { status = code; });
      return status;
    },
  };
}
module.exports = { createApp };
