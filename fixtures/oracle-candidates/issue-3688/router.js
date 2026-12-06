// router.js
'use strict'

function Router (opts) {
  if (!(this instanceof Router)) {
    return new Router(opts)
  }
  this.opts = opts
}

Router.prototype.on = function on (method, path) {
  return this
}

module.exports = Router
