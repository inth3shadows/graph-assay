var express = require('../..');
var app = express();

function tally(req, res, next) {
  next();
}

app.get('/middleware', tally, function (req, res) {});
