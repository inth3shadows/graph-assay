var express = require('../..');
var app = express();

function count(req, res, next) {
  next();
}

app.get('/middleware', count, function (req, res) {});
