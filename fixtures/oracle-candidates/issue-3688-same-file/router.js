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

function withNew () {
  const r = new Router()
  r.on('GET', '/a')
}

function withoutNew () {
  const r = Router()
  r.on('GET', '/b')
}

module.exports = Router
