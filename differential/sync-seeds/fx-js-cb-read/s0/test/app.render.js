var assert = require('assert');
var tmpl = require('./support/tmpl');

function createApp(app) {
  assert.strictEqual(1, 1);
  app.engine('.tmpl', tmpl);
  return app;
}
