class Route {
  constructor(path) {
    this.path = path;
    this.handlers = {};
  }
  get(fn) {
    this.handlers.get = fn;
    return this;
  }
  post(fn) {
    this.handlers.post = fn;
    return this;
  }
}
class Router {
  constructor() {
    this.routes = [];
  }
  route(path) {
    const r = new Route(path);
    this.routes.push(r);
    return r;
  }
}
module.exports = { Router };
