var setPrototypeOf = require('setprototypeof')

exports.mount = function mount(child, parent) {
  setPrototypeOf(child.request, parent.request)
}
