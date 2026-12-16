var setPrototypeOf = require('setprototypeof')
var app = exports = module.exports = {};

app.init = function init() {
  Object.defineProperty(this, 'router', {
    get: function getrouter() {
      return null;
    }
  });
};

// router is created lazily
