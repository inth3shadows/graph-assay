var assert = require('assert');
var tmpl = require('./support/tmpl');

function createApp(app) {
  assert.strictEqual(count, 1);
  app.engine('.tmpl', tmpl);
  return app;
}
