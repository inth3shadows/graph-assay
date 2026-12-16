var assert = require('assert');
var tmpl = require('./support/tmpl');

function createApp(app) {
  app.engine('.tmpl', tmpl);
  return app;
}
